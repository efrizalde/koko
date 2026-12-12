//! `koko pair`: create a single-use pairing code on this host, print it with the host identity and
//! the addresses to use, and optionally wait until a device has used it. Built for headless hosts,
//! where no desktop window can show the invitation.
//!
//! Pairing itself is unchanged: whoever presents the code before it expires gets a token with the
//! role chosen here. Waiting only reports what happened; it never grants, approves, or extends
//! anything, and it never prints the device's token.

use std::future::Future;
use std::io::{IsTerminal, Write};
use std::path::Path;
use std::time::Duration;

use anyhow::{Result, anyhow};
use chrono::{DateTime, Utc};
use koko_client::Client;
use koko_protocol::methods::*;
use koko_protocol::*;

pub(crate) struct PairArgs {
    pub label: Option<String>,
    pub role: String,
    pub allow_elevated: bool,
    pub address: Option<String>,
    pub tailscale: bool,
    pub no_qr: bool,
    pub wait: bool,
    pub no_wait: bool,
}

/// The global flags that pick which daemon a follow-up command must reach. The token is
/// deliberately absent: it is never echoed into output that may end up in a log.
pub(crate) struct Target<'a> {
    pub url: Option<&'a str>,
    pub data_dir: Option<&'a Path>,
    pub token_given: bool,
}

const POLL: Duration = Duration::from_secs(1);
/// How many consecutive `expired` answers before the code's own expiry count as final. A daemon
/// that restarted forgets its codes; one answer could also land between a code being spent and
/// the join being recorded.
const EARLY_EXPIRED_CONFIRMATIONS: u32 = 3;

pub(crate) async fn run(client: &Client, args: PairArgs, json: bool, target: Target<'_>) -> Result<()> {
    // Validate before minting a code, so a typo doesn't waste an invitation.
    let address = args.address.map(|value| koko_client::address::normalize(&value)).transpose()?;
    let role = args
        .role
        .parse::<ClientRole>()
        .map_err(|()| anyhow!("unknown pairing role {:?}; use viewer, agent, operator, or admin", args.role))?;
    let info = client.call::<DaemonInfoMethod>(Empty {}).await?;
    if args.tailscale {
        let exposure = client.call::<ExposureSet>(ExposureSetParams { tailscale: true, mode: None }).await?;
        if !json {
            eprintln!("Listening on {}", exposure.listeners.join(", "));
        }
    }
    let mut pairing = client
        .call::<PairingCreate>(PairingCreateParams {
            label: args.label,
            role: Some(role),
            allow_elevated: args.allow_elevated,
            ..Default::default()
        })
        .await?;
    if let Some(address) = address {
        pairing.endpoints = vec![address];
    }
    let report = koko_client::pairing::PairingReport::new(&pairing, &info.environment_id)?;
    let terminal = std::io::stdout().is_terminal();
    let wait = should_wait(args.wait, args.no_wait, json, terminal);
    let mut out = std::io::stdout().lock();
    if json {
        // While waiting, each answer is one line, so a reader can act on the code before the join.
        let text = if wait { serde_json::to_string(&report)? } else { serde_json::to_string_pretty(&report)? };
        writeln!(out, "{text}")?;
    } else {
        write!(out, "{}", report.render_with(koko_client::pairing::RenderOptions { qr: terminal && !args.no_qr }))?;
    }
    out.flush()?;
    drop(out);
    if !wait {
        return Ok(());
    }
    let Some(pairing_id) = pairing.pairing_id else {
        eprintln!("This daemon cannot report when a device joins. Run `koko tokens` later to see paired devices.");
        return Ok(());
    };
    if !json {
        eprintln!(
            "Waiting for a device to use the code. Stopping the wait (Ctrl+C) does not cancel the code; it stays valid until it expires."
        );
    }
    let outcome =
        wait_for_join(pairing.expires_at, POLL, || async { client.call::<PairingStatus>(PairingStatusParams { pairing_id }).await })
            .await?;
    match outcome {
        WaitOutcome::Joined(device) => {
            if json {
                let status = PairingStatusResult { state: PairingState::Joined, expires_at: None, device: Some(device) };
                println!("{}", serde_json::to_string(&status)?);
            } else {
                print!("{}", joined_text(&device, &target));
            }
            Ok(())
        }
        WaitOutcome::Expired => {
            if json {
                let status = PairingStatusResult { state: PairingState::Expired, expires_at: None, device: None };
                println!("{}", serde_json::to_string(&status)?);
            }
            Err(anyhow!("No device used the pairing code before it expired. Run `koko pair` again for a new one"))
        }
        WaitOutcome::Forgotten => Err(anyhow!(
            "The daemon no longer knows this pairing code (it may have restarted). Run `koko tokens` to see whether a device joined, or `koko pair` for a new code"
        )),
    }
}

/// Wait by default only for a person at a terminal, so scripts and `--json` callers keep getting
/// the invitation and an immediate exit unless they ask for `--wait`.
pub(crate) fn should_wait(wait: bool, no_wait: bool, json: bool, terminal: bool) -> bool {
    if no_wait {
        false
    } else if wait {
        true
    } else {
        !json && terminal
    }
}

#[derive(Debug)]
pub(crate) enum WaitOutcome {
    Joined(PairedDevice),
    /// The code reached its expiry unused.
    Expired,
    /// The daemon stopped knowing the code before its expiry.
    Forgotten,
}

pub(crate) async fn wait_for_join<F, Fut>(expires_at: DateTime<Utc>, poll: Duration, mut fetch: F) -> Result<WaitOutcome>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<PairingStatusResult>>,
{
    let mut early_expired = 0;
    loop {
        let status = fetch().await?;
        match status.state {
            PairingState::Joined => {
                return status.device.map(WaitOutcome::Joined).ok_or_else(|| anyhow!("the daemon reported a join without its device"));
            }
            PairingState::Pending => early_expired = 0,
            PairingState::Expired if Utc::now() >= expires_at => return Ok(WaitOutcome::Expired),
            PairingState::Expired => {
                early_expired += 1;
                if early_expired >= EARLY_EXPIRED_CONFIRMATIONS {
                    return Ok(WaitOutcome::Forgotten);
                }
            }
        }
        tokio::time::sleep(poll).await;
    }
}

/// The device chose its own name, so it is shown without control characters (no terminal escapes)
/// and kept short.
fn printable(label: &str) -> String {
    let clean: String = label.chars().filter(|c| !c.is_control()).collect();
    let clean = clean.trim();
    if clean.chars().count() > 80 { format!("{}…", clean.chars().take(79).collect::<String>()) } else { clean.to_string() }
}

/// A word that is safe to paste into a POSIX shell as one argument.
fn shell_word(value: &str) -> String {
    if !value.is_empty() && value.chars().all(|c| c.is_ascii_alphanumeric() || "-_./:=@%+,".contains(c)) {
        value.to_string()
    } else {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
}

fn command_prefix(target: &Target<'_>) -> String {
    let mut prefix = String::from("koko");
    if let Some(dir) = target.data_dir {
        prefix.push_str(" --data-dir ");
        prefix.push_str(&shell_word(&dir.to_string_lossy()));
    }
    if let Some(url) = target.url {
        prefix.push_str(" --url ");
        prefix.push_str(&shell_word(url));
    }
    prefix
}

pub(crate) fn joined_text(device: &PairedDevice, target: &Target<'_>) -> String {
    use std::fmt::Write as _;
    let mut out = String::new();
    let label = printable(&device.label);
    let label = if label.is_empty() { "(unnamed device)".to_string() } else { label };
    writeln!(out, "\nA device joined: {label}").unwrap();
    writeln!(out, "  Role: {}", device.role).unwrap();
    writeln!(out, "  Joined: {}", device.joined_at.format("%Y-%m-%d %H:%M:%S UTC")).unwrap();
    writeln!(out, "  Device token id: {}", device.token_id).unwrap();
    if matches!(device.role, ClientRole::Operator | ClientRole::Admin) {
        writeln!(out, "Its privileged actions still need step-up confirmation on this host.").unwrap();
    }
    writeln!(out, "\nThe device has access now. If you don't recognize it, remove its access:").unwrap();
    writeln!(out, "  {} tokens revoke {}", command_prefix(target), device.token_id).unwrap();
    if target.token_given {
        writeln!(out, "  (add the same --token you used here)").unwrap();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn device(label: &str, role: ClientRole) -> PairedDevice {
        PairedDevice { token_id: uuid::Uuid::nil(), label: label.into(), role, joined_at: Utc::now() }
    }

    fn scripted(answers: Vec<PairingStatusResult>) -> (Arc<Mutex<usize>>, impl FnMut() -> std::future::Ready<Result<PairingStatusResult>>) {
        let calls = Arc::new(Mutex::new(0));
        let seen = calls.clone();
        let fetch = move || {
            let mut n = seen.lock().unwrap();
            let answer = answers[(*n).min(answers.len() - 1)].clone();
            *n += 1;
            std::future::ready(Ok(answer))
        };
        (calls, fetch)
    }

    fn status(state: PairingState, device: Option<PairedDevice>) -> PairingStatusResult {
        PairingStatusResult { state, expires_at: None, device }
    }

    #[test]
    fn waits_only_for_a_person_at_a_terminal_unless_told() {
        assert!(should_wait(false, false, false, true));
        assert!(!should_wait(false, false, false, false), "pipes and logs return at once");
        assert!(!should_wait(false, false, true, true), "--json returns at once");
        assert!(should_wait(true, false, true, false), "--wait forces it");
        assert!(!should_wait(true, true, false, true), "--no-wait wins");
    }

    #[tokio::test]
    async fn reports_the_device_once_it_joins() {
        let (calls, fetch) = scripted(vec![
            status(PairingState::Pending, None),
            status(PairingState::Pending, None),
            status(PairingState::Joined, Some(device("Phone", ClientRole::Agent))),
        ]);
        let outcome = wait_for_join(Utc::now() + chrono::Duration::minutes(10), Duration::from_millis(1), fetch).await.unwrap();
        assert!(matches!(outcome, WaitOutcome::Joined(d) if d.label == "Phone" && d.role == ClientRole::Agent));
        assert_eq!(*calls.lock().unwrap(), 3);
    }

    #[tokio::test]
    async fn expiry_ends_the_wait_without_a_device() {
        let (_, fetch) = scripted(vec![status(PairingState::Expired, None)]);
        let outcome = wait_for_join(Utc::now() - chrono::Duration::seconds(1), Duration::from_millis(1), fetch).await.unwrap();
        assert!(matches!(outcome, WaitOutcome::Expired));
    }

    #[tokio::test]
    async fn one_early_expired_answer_is_not_final() {
        // Between a code being spent and its join being recorded, the daemon can answer `expired` once.
        let (_, fetch) = scripted(vec![
            status(PairingState::Pending, None),
            status(PairingState::Expired, None),
            status(PairingState::Joined, Some(device("Laptop", ClientRole::Viewer))),
        ]);
        let outcome = wait_for_join(Utc::now() + chrono::Duration::minutes(10), Duration::from_millis(1), fetch).await.unwrap();
        assert!(matches!(outcome, WaitOutcome::Joined(_)));
        let (calls, fetch) = scripted(vec![status(PairingState::Expired, None)]);
        let outcome = wait_for_join(Utc::now() + chrono::Duration::minutes(10), Duration::from_millis(1), fetch).await.unwrap();
        assert!(matches!(outcome, WaitOutcome::Forgotten));
        assert_eq!(*calls.lock().unwrap(), EARLY_EXPIRED_CONFIRMATIONS as usize);
    }

    #[tokio::test]
    async fn a_join_without_a_device_is_an_error_not_a_success() {
        let (_, fetch) = scripted(vec![status(PairingState::Joined, None)]);
        assert!(wait_for_join(Utc::now() + chrono::Duration::minutes(10), Duration::from_millis(1), fetch).await.is_err());
    }

    #[test]
    fn joined_text_names_the_exact_revoke_command_and_never_approves() {
        let target = Target { url: None, data_dir: None, token_given: false };
        let text = joined_text(&device("Phone", ClientRole::Agent), &target);
        assert!(text.contains("A device joined: Phone"));
        assert!(text.contains("Role: agent"));
        assert!(text.contains(&format!("  koko tokens revoke {}\n", uuid::Uuid::nil())));
        assert!(!text.to_lowercase().contains("approve"));
        assert!(!text.contains("step-up"));

        let dir = Path::new("/srv/koko data");
        let target = Target { url: Some("ws://127.0.0.1:4173/ws"), data_dir: Some(dir), token_given: true };
        let text = joined_text(&device("Box", ClientRole::Admin), &target);
        assert!(text.contains("koko --data-dir '/srv/koko data' --url ws://127.0.0.1:4173/ws tokens revoke"), "{text}");
        assert!(text.contains("add the same --token"));
        assert!(text.contains("step-up confirmation on this host"));
    }

    #[test]
    fn a_device_chosen_label_cannot_inject_terminal_escapes() {
        let target = Target { url: None, data_dir: None, token_given: false };
        let text = joined_text(&device("Evil\u{1b}]52;c;cm0gLXJm\u{7}\u{1b}[2J\nkoko tokens revoke all", ClientRole::Agent), &target);
        assert!(!text.chars().any(|c| c.is_control() && c != '\n'), "{text:?}");
        assert!(text.contains("A device joined: Evil]52;c;cm0gLXJm[2Jkoko tokens revoke all\n"));
        let long = joined_text(&device(&"x".repeat(500), ClientRole::Agent), &target);
        assert!(long.lines().all(|line| line.chars().count() < 120));
        assert!(joined_text(&device(" \u{7} ", ClientRole::Agent), &target).contains("(unnamed device)"));
    }

    #[test]
    fn shell_words_quote_anything_unusual() {
        assert_eq!(shell_word("/home/me/.koko"), "/home/me/.koko");
        assert_eq!(shell_word("a b"), "'a b'");
        assert_eq!(shell_word("it's"), "'it'\\''s'");
        assert_eq!(shell_word("$(rm)"), "'$(rm)'");
        assert_eq!(shell_word(""), "''");
    }
}

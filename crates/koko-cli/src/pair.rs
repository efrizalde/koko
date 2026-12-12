//! `koko pair`: create a single-use pairing code on this host, print it with the host identity and
//! the addresses to use, and optionally wait until a device has used it. Built for headless hosts,
//! where no desktop window can show the invitation.
//!
//! By default a device that uses the code only asks to join: it gets nothing until someone on this
//! host approves it, at the prompt while waiting or with `koko pair approve`. `--no-approval` keeps
//! the older behaviour, where the code alone lets a device in. Waiting never prints the device's
//! token, and the device's chosen name is shown as untrusted text.

use std::future::Future;
use std::io::{IsTerminal, Write};
use std::path::Path;
use std::time::Duration;

use anyhow::{Result, anyhow};
use chrono::{DateTime, Utc};
use clap::Subcommand;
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
    pub no_approval: bool,
}

/// Follow-up commands for an invitation, by the `pairing_id` that `koko pair` printed.
#[derive(Subcommand)]
pub enum PairCmd {
    /// Show where an invitation stands and, when a device is waiting, who is asking.
    Status { pairing_id: String },
    /// Let the waiting device join with the role the invitation grants.
    Approve { pairing_id: String },
    /// Refuse the waiting device. The code is used up and nothing is granted.
    Reject { pairing_id: String },
    /// Withdraw an invitation no device has joined with yet: an unused code stops working.
    Cancel { pairing_id: String },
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
    let require_approval = !args.no_approval;
    let mut pairing = client
        .call::<PairingCreate>(PairingCreateParams {
            label: args.label,
            role: Some(role),
            allow_elevated: args.allow_elevated,
            require_approval,
            ..Default::default()
        })
        .await?;
    // An older daemon ignores the request for approval. Its code is never shown, so it cannot be used.
    if require_approval && !pairing.require_approval {
        return Err(anyhow!(
            "This daemon cannot hold devices for approval. Update it, or run `koko pair --no-approval` to let the code alone pair a device"
        ));
    }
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
    let Some(pairing_id) = pairing.pairing_id else {
        if wait {
            eprintln!("This daemon cannot report when a device joins. Run `koko tokens` later to see paired devices.");
        }
        return Ok(());
    };
    if !wait {
        if !json {
            eprint!("{}", follow_up_text(pairing_id, require_approval, &target));
        }
        return Ok(());
    }
    let interactive = !json && terminal && std::io::stdin().is_terminal();
    if !json {
        eprintln!(
            "Waiting for a device to use the code. Stopping the wait (Ctrl+C) does not cancel the code; to withdraw it, run:\n  {} pair cancel {pairing_id}",
            command_prefix(&target)
        );
    }
    let on_request = |request: PairingRequest, expires_at: DateTime<Utc>| {
        let target = &target;
        async move {
            if json {
                let status = PairingStatusResult {
                    state: PairingState::AwaitingApproval,
                    expires_at: Some(expires_at),
                    device: None,
                    request: Some(request),
                };
                println!("{}", serde_json::to_string(&status)?);
                return Ok(());
            }
            eprint!("{}", request_text(&request, expires_at));
            if !interactive {
                eprint!("{}", decision_commands(pairing_id, target));
                return Ok(());
            }
            if ask_yes_no("Let this device join? Type y to approve; anything else rejects it [y/N]: ").await? {
                match client.call::<PairingApprove>(PairingStatusParams { pairing_id }).await {
                    Ok(_) => eprintln!("Approved. Waiting for the device to finish joining."),
                    Err(error) => eprintln!("Could not approve: {error}"),
                }
            } else {
                match client.call::<PairingReject>(PairingStatusParams { pairing_id }).await {
                    Ok(_) => eprintln!("Rejected."),
                    Err(error) => eprintln!("Could not reject: {error}"),
                }
            }
            Ok(())
        }
    };
    let fetch = || async { client.call::<PairingStatus>(PairingStatusParams { pairing_id }).await };
    let outcome = wait_for_join(pairing.expires_at, POLL, fetch, on_request).await?;
    let print_json = |state, device, request| -> Result<()> {
        if json {
            println!("{}", serde_json::to_string(&PairingStatusResult { state, expires_at: None, device, request })?);
        }
        Ok(())
    };
    match outcome {
        WaitOutcome::Joined(device) => {
            if !json {
                print!("{}", joined_text(&device, &target));
            }
            print_json(PairingState::Joined, Some(device), None)
        }
        WaitOutcome::Rejected(request) => {
            print_json(PairingState::Rejected, None, request)?;
            Err(anyhow!("The device was rejected and got no access. The code is used up; run `koko pair` again for a new one"))
        }
        WaitOutcome::Cancelled => {
            print_json(PairingState::Cancelled, None, None)?;
            Err(anyhow!("The invitation was cancelled before any device joined"))
        }
        WaitOutcome::Expired => {
            print_json(PairingState::Expired, None, None)?;
            Err(anyhow!("No device joined before the invitation expired. Run `koko pair` again for a new one"))
        }
        WaitOutcome::Forgotten => Err(anyhow!(
            "The daemon no longer knows this pairing code (it may have restarted). Run `koko tokens` to see whether a device joined, or `koko pair` for a new code"
        )),
    }
}

/// `koko pair status|approve|reject|cancel <pairing_id>`.
pub(crate) async fn run_command(client: &Client, cmd: PairCmd, json: bool) -> Result<()> {
    let (status, done) = match cmd {
        PairCmd::Status { pairing_id } => {
            (client.call::<PairingStatus>(PairingStatusParams { pairing_id: parse_id(&pairing_id)? }).await?, None)
        }
        PairCmd::Approve { pairing_id } => (
            client.call::<PairingApprove>(PairingStatusParams { pairing_id: parse_id(&pairing_id)? }).await?,
            Some("Approved. The device can finish joining now."),
        ),
        PairCmd::Reject { pairing_id } => (
            client.call::<PairingReject>(PairingStatusParams { pairing_id: parse_id(&pairing_id)? }).await?,
            Some("Rejected. The device got no access, and the code is used up."),
        ),
        PairCmd::Cancel { pairing_id } => (
            client.call::<PairingCancel>(PairingStatusParams { pairing_id: parse_id(&pairing_id)? }).await?,
            Some("Cancelled. No device can join with this invitation now."),
        ),
    };
    if json {
        println!("{}", serde_json::to_string_pretty(&status)?);
    } else {
        if let Some(done) = done {
            println!("{done}");
        }
        print!("{}", status_text(&status));
    }
    Ok(())
}

fn parse_id(value: &str) -> Result<uuid::Uuid> {
    value.trim().parse().map_err(|_| anyhow!("{value:?} is not a pairing id; use the pairing_id that `koko pair` printed"))
}

/// Ask on the terminal. Reading blocks, so it runs off the async runtime; end of input means no.
async fn ask_yes_no(prompt: &'static str) -> Result<bool> {
    let answer = tokio::task::spawn_blocking(move || -> std::io::Result<String> {
        eprint!("{prompt}");
        std::io::stderr().flush()?;
        let mut line = String::new();
        std::io::stdin().read_line(&mut line)?;
        Ok(line)
    })
    .await??;
    Ok(is_yes(&answer))
}

pub(crate) fn is_yes(answer: &str) -> bool {
    matches!(answer.trim().to_ascii_lowercase().as_str(), "y" | "yes")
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
    /// The host rejected the device that asked to join.
    Rejected(Option<PairingRequest>),
    /// The invitation was withdrawn before any device joined.
    Cancelled,
    /// The code, or the device's request, reached its expiry unused.
    Expired,
    /// The daemon stopped knowing the code before its expiry.
    Forgotten,
}

/// Poll until the invitation ends. `on_request` runs once, when a device first asks for approval;
/// it may decide, or only say how to, and the wait carries on either way.
pub(crate) async fn wait_for_join<F, Fut, D, DFut>(
    expires_at: DateTime<Utc>,
    poll: Duration,
    mut fetch: F,
    mut on_request: D,
) -> Result<WaitOutcome>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<PairingStatusResult>>,
    D: FnMut(PairingRequest, DateTime<Utc>) -> DFut,
    DFut: Future<Output = Result<()>>,
{
    let mut early_expired = 0;
    let mut deadline = expires_at;
    let mut asked = false;
    loop {
        let status = fetch().await?;
        // A device's request outlives the code it spent, so the wait follows the later of the two.
        if let Some(later) = status.expires_at.filter(|at| *at > deadline) {
            deadline = later;
        }
        match status.state {
            PairingState::Joined => {
                return status.device.map(WaitOutcome::Joined).ok_or_else(|| anyhow!("the daemon reported a join without its device"));
            }
            PairingState::Rejected => return Ok(WaitOutcome::Rejected(status.request)),
            PairingState::Cancelled => return Ok(WaitOutcome::Cancelled),
            PairingState::Pending | PairingState::Approved => early_expired = 0,
            PairingState::AwaitingApproval => {
                early_expired = 0;
                if !asked {
                    asked = true;
                    let request = status.request.ok_or_else(|| anyhow!("the daemon reported a request without saying who asks"))?;
                    on_request(request, status.expires_at.unwrap_or(deadline)).await?;
                    continue;
                }
            }
            PairingState::Expired if Utc::now() >= deadline => return Ok(WaitOutcome::Expired),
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

fn shown_label(label: &str) -> String {
    let label = printable(label);
    if label.is_empty() { "(unnamed device)".to_string() } else { label }
}

/// Who is asking to join. The name is the device's own claim; the address is what this host saw.
pub(crate) fn request_text(request: &PairingRequest, expires_at: DateTime<Utc>) -> String {
    use std::fmt::Write as _;
    let mut out = String::new();
    writeln!(out, "\nA device asks to join: {}", shown_label(&request.label)).unwrap();
    writeln!(out, "  Role it would get: {}", request.role).unwrap();
    writeln!(out, "  From address: {}", request.source.as_deref().unwrap_or("unknown")).unwrap();
    writeln!(out, "  Asked: {}", request.requested_at.format("%Y-%m-%d %H:%M:%S UTC")).unwrap();
    writeln!(out, "  Request lapses: {}", expires_at.format("%Y-%m-%d %H:%M:%S UTC")).unwrap();
    writeln!(out, "The device chose its own name. Approve only a device you are pairing right now.").unwrap();
    out
}

fn decision_commands(pairing_id: uuid::Uuid, target: &Target<'_>) -> String {
    let prefix = command_prefix(target);
    let mut out = format!("To let it join:  {prefix} pair approve {pairing_id}\nTo refuse it:    {prefix} pair reject {pairing_id}\n");
    if target.token_given {
        out.push_str("(add the same --token you used here)\n");
    }
    out
}

/// What to run next when `koko pair` returns without waiting.
pub(crate) fn follow_up_text(pairing_id: uuid::Uuid, require_approval: bool, target: &Target<'_>) -> String {
    use std::fmt::Write as _;
    let prefix = command_prefix(target);
    let mut out = String::new();
    writeln!(out, "Pairing id: {pairing_id}").unwrap();
    if require_approval {
        writeln!(out, "A device that uses the code waits until you approve it. See who is asking with:").unwrap();
        writeln!(out, "  {prefix} pair status {pairing_id}").unwrap();
        out.push_str(&decision_commands(pairing_id, target));
    } else {
        writeln!(out, "Any device that uses the code joins at once.").unwrap();
    }
    writeln!(out, "To withdraw the code before it is used:  {prefix} pair cancel {pairing_id}").unwrap();
    if target.token_given && !require_approval {
        writeln!(out, "(add the same --token you used here)").unwrap();
    }
    out
}

pub(crate) fn status_text(status: &PairingStatusResult) -> String {
    use std::fmt::Write as _;
    let mut out = String::new();
    let state = match status.state {
        PairingState::Pending => "Waiting for a device to use the code",
        PairingState::AwaitingApproval => "A device is waiting for approval",
        PairingState::Approved => "Approved; the device has not finished joining yet",
        PairingState::Joined => "A device joined",
        PairingState::Rejected => "Rejected; the device got no access",
        PairingState::Cancelled => "Cancelled before any device joined",
        PairingState::Expired => "Expired, or no longer known to the daemon",
    };
    writeln!(out, "Status: {state}").unwrap();
    if let Some(expires_at) = status.expires_at {
        writeln!(out, "  Until: {}", expires_at.format("%Y-%m-%d %H:%M:%S UTC")).unwrap();
    }
    if let Some(request) = &status.request {
        writeln!(out, "  Device (its own name): {}", shown_label(&request.label)).unwrap();
        writeln!(out, "  Role: {}", request.role).unwrap();
        writeln!(out, "  From address: {}", request.source.as_deref().unwrap_or("unknown")).unwrap();
    }
    if let Some(device) = &status.device {
        writeln!(out, "  Device: {}", shown_label(&device.label)).unwrap();
        writeln!(out, "  Role: {}", device.role).unwrap();
        writeln!(out, "  Device token id: {}", device.token_id).unwrap();
    }
    out
}

pub(crate) fn joined_text(device: &PairedDevice, target: &Target<'_>) -> String {
    use std::fmt::Write as _;
    let mut out = String::new();
    writeln!(out, "\nA device joined: {}", shown_label(&device.label)).unwrap();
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
        PairingStatusResult { state, expires_at: None, device, request: None }
    }

    fn asking(label: &str, expires_at: Option<DateTime<Utc>>) -> PairingStatusResult {
        PairingStatusResult {
            state: PairingState::AwaitingApproval,
            expires_at,
            device: None,
            request: Some(PairingRequest {
                label: label.into(),
                role: ClientRole::Agent,
                source: Some("192.168.1.20".into()),
                requested_at: Utc::now(),
            }),
        }
    }

    fn never_asked(_: PairingRequest, _: DateTime<Utc>) -> std::future::Ready<Result<()>> {
        panic!("no device asked for approval")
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
        let outcome =
            wait_for_join(Utc::now() + chrono::Duration::minutes(10), Duration::from_millis(1), fetch, never_asked).await.unwrap();
        assert!(matches!(outcome, WaitOutcome::Joined(d) if d.label == "Phone" && d.role == ClientRole::Agent));
        assert_eq!(*calls.lock().unwrap(), 3);
    }

    #[tokio::test]
    async fn expiry_ends_the_wait_without_a_device() {
        let (_, fetch) = scripted(vec![status(PairingState::Expired, None)]);
        let outcome = wait_for_join(Utc::now() - chrono::Duration::seconds(1), Duration::from_millis(1), fetch, never_asked).await.unwrap();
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
        let outcome =
            wait_for_join(Utc::now() + chrono::Duration::minutes(10), Duration::from_millis(1), fetch, never_asked).await.unwrap();
        assert!(matches!(outcome, WaitOutcome::Joined(_)));
        let (calls, fetch) = scripted(vec![status(PairingState::Expired, None)]);
        let outcome =
            wait_for_join(Utc::now() + chrono::Duration::minutes(10), Duration::from_millis(1), fetch, never_asked).await.unwrap();
        assert!(matches!(outcome, WaitOutcome::Forgotten));
        assert_eq!(*calls.lock().unwrap(), EARLY_EXPIRED_CONFIRMATIONS as usize);
    }

    #[tokio::test]
    async fn a_join_without_a_device_is_an_error_not_a_success() {
        let (_, fetch) = scripted(vec![status(PairingState::Joined, None)]);
        assert!(wait_for_join(Utc::now() + chrono::Duration::minutes(10), Duration::from_millis(1), fetch, never_asked).await.is_err());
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

    #[tokio::test]
    async fn a_waiting_device_is_put_to_the_host_once_and_the_wait_follows_its_request() {
        // The request lapses after the code would have; an `expired` answer before then is not final.
        let request_lapses = Utc::now() + chrono::Duration::minutes(10);
        let (_, fetch) = scripted(vec![
            status(PairingState::Pending, None),
            asking("Phone", Some(request_lapses)),
            asking("Phone", Some(request_lapses)),
            status(PairingState::Approved, None),
            status(PairingState::Joined, Some(device("Phone", ClientRole::Agent))),
        ]);
        let asked = Arc::new(Mutex::new(Vec::new()));
        let seen = asked.clone();
        let on_request = move |request: PairingRequest, lapses: DateTime<Utc>| {
            seen.lock().unwrap().push((request.label, lapses));
            std::future::ready(Ok(()))
        };
        let outcome = wait_for_join(Utc::now() - chrono::Duration::seconds(1), Duration::from_millis(1), fetch, on_request).await.unwrap();
        assert!(matches!(outcome, WaitOutcome::Joined(_)));
        assert_eq!(*asked.lock().unwrap(), vec![("Phone".to_string(), request_lapses)], "asked once, with the request's own expiry");

        let (_, fetch) = scripted(vec![
            asking("Phone", Some(request_lapses)),
            status(PairingState::Expired, None),
            status(PairingState::Expired, None),
            status(PairingState::Expired, None),
        ]);
        let outcome =
            wait_for_join(Utc::now() - chrono::Duration::seconds(1), Duration::from_millis(1), fetch, |_, _| std::future::ready(Ok(())))
                .await
                .unwrap();
        assert!(matches!(outcome, WaitOutcome::Forgotten), "the request's later expiry is what counts: {outcome:?}");
    }

    #[tokio::test]
    async fn rejection_and_cancellation_end_the_wait_without_a_device() {
        let (_, fetch) = scripted(vec![asking("Stranger", None), status(PairingState::Rejected, None)]);
        let outcome =
            wait_for_join(Utc::now() + chrono::Duration::minutes(10), Duration::from_millis(1), fetch, |_, _| std::future::ready(Ok(())))
                .await
                .unwrap();
        assert!(matches!(outcome, WaitOutcome::Rejected(_)));
        let (_, fetch) = scripted(vec![status(PairingState::Cancelled, None)]);
        let outcome =
            wait_for_join(Utc::now() + chrono::Duration::minutes(10), Duration::from_millis(1), fetch, never_asked).await.unwrap();
        assert!(matches!(outcome, WaitOutcome::Cancelled));
        let (_, fetch) = scripted(vec![status(PairingState::AwaitingApproval, None)]);
        let result = wait_for_join(Utc::now() + chrono::Duration::minutes(10), Duration::from_millis(1), fetch, never_asked).await;
        assert!(result.is_err(), "a request without its device details is never put to the host");
    }

    #[test]
    fn only_an_explicit_yes_approves() {
        for yes in ["y", "Y", "yes", " YES \n"] {
            assert!(is_yes(yes), "{yes:?}");
        }
        for no in ["", "\n", "n", "no", "yep", "ok", "y y"] {
            assert!(!is_yes(no), "{no:?}");
        }
    }

    #[test]
    fn a_request_shows_the_seen_address_and_an_untrusted_name_with_exact_commands() {
        let request = PairingRequest {
            label: "My\u{1b}[2J Phone".into(),
            role: ClientRole::Operator,
            source: Some("100.64.0.3".into()),
            requested_at: Utc::now(),
        };
        let text = request_text(&request, Utc::now());
        assert!(text.contains("A device asks to join: My[2J Phone\n"), "{text}");
        assert!(text.contains("Role it would get: operator"));
        assert!(text.contains("From address: 100.64.0.3"));
        assert!(text.contains("chose its own name"));
        assert!(!text.chars().any(|c| c.is_control() && c != '\n'));

        let id = uuid::Uuid::nil();
        let target = Target { url: Some("ws://127.0.0.1:4173/ws"), data_dir: None, token_given: true };
        let commands = decision_commands(id, &target);
        assert!(commands.contains(&format!("koko --url ws://127.0.0.1:4173/ws pair approve {id}\n")), "{commands}");
        assert!(commands.contains(&format!("koko --url ws://127.0.0.1:4173/ws pair reject {id}\n")));
        assert!(commands.contains("add the same --token"));

        let target = Target { url: None, data_dir: None, token_given: false };
        let follow = follow_up_text(id, true, &target);
        assert!(follow.contains(&format!("koko pair status {id}")) && follow.contains(&format!("koko pair cancel {id}")), "{follow}");
        assert!(follow.contains("waits until you approve it"));
        let open = follow_up_text(id, false, &target);
        assert!(open.contains("joins at once") && !open.contains("approve"), "{open}");
    }

    #[test]
    fn status_text_names_each_state_and_never_hides_who_asked() {
        let text = status_text(&asking("Tablet", Some(Utc::now())));
        assert!(text.contains("A device is waiting for approval") && text.contains("Device (its own name): Tablet"), "{text}");
        assert!(text.contains("From address: 192.168.1.20"));
        let joined = status_text(&status(PairingState::Joined, Some(device("Box", ClientRole::Viewer))));
        assert!(joined.contains("Device token id") && joined.contains("Role: viewer"));
        assert!(status_text(&status(PairingState::Cancelled, None)).contains("Cancelled"));
        assert!(status_text(&status(PairingState::Rejected, None)).contains("got no access"));
        assert!(parse_id("not-an-id").is_err());
        assert_eq!(parse_id(&format!(" {} ", uuid::Uuid::nil())).unwrap(), uuid::Uuid::nil());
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

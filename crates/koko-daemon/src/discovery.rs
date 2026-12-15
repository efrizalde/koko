//! Host-side endpoint discovery and Tailscale Serve configuration. Never infer
//! reachability from an outbound IP: only advertise interfaces covered by the
//! listener or an actual Serve proxy.

use koko_protocol::process::NoWindow;
use std::collections::HashSet;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use serde_json::Value;
use tokio::process::Command;

/// Fallback HTTPS ports Koko tries when Tailscale Serve `:443` is already in use.
pub const SERVE_FALLBACK_PORTS: &[u16] = &[8443, 8444, 8445, 8446, 8447, 8448, 8449, 10000];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TailscaleAccessInfo {
    pub installed: bool,
    pub running: bool,
    pub detail: Option<String>,
    pub ip: Option<IpAddr>,
    pub dns_name: Option<String>,
    pub magic_dns_enabled: bool,
    pub https_certs_enabled: bool,
    pub serve_url: Option<String>,
    pub serve_port: Option<u16>,
}

#[cfg(not(target_os = "windows"))]
async fn output(program: &str, args: &[&str]) -> Option<String> {
    output_within(program, args, Duration::from_secs(2)).await
}

/// Run a command, killing it when it outlives `timeout`; `None` on any failure.
pub(crate) async fn output_within(program: &str, args: &[&str], timeout: Duration) -> Option<String> {
    let (success, stdout) = run_within(program, args, timeout).await?;
    success.then_some(stdout)
}

/// Like [`output_within`] but also returns the stdout of a command that exited
/// non-zero (`lsof` exits 1 when it finds nothing). `None` if it could not run or timed out.
pub(crate) async fn run_within(program: &str, args: &[&str], timeout: Duration) -> Option<(bool, String)> {
    try_run_within(program, args, timeout).await.ok()
}

pub(crate) async fn try_run_within(program: &str, args: &[&str], timeout: Duration) -> std::io::Result<(bool, String)> {
    let output = tokio::time::timeout(timeout, Command::new(program).no_window().args(args).kill_on_drop(true).output()).await??;
    Ok((output.status.success(), String::from_utf8_lossy(&output.stdout).into_owned()))
}

pub(crate) fn tailscale_candidates() -> Vec<PathBuf> {
    let mut list = vec![PathBuf::from(if cfg!(windows) { "tailscale.exe" } else { "tailscale" })];
    if cfg!(target_os = "macos") {
        list.extend(
            ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale"]
                .map(PathBuf::from),
        );
    } else if cfg!(windows) {
        list.extend([r"C:\Program Files\Tailscale\tailscale.exe", r"C:\Program Files (x86)\Tailscale\tailscale.exe"].map(PathBuf::from));
    } else {
        list.extend(["/usr/bin/tailscale", "/usr/sbin/tailscale", "/usr/local/bin/tailscale"].map(PathBuf::from));
    }
    list
}

async fn tailscale_exec(args: &[&str], timeout: Duration) -> Option<std::process::Output> {
    for candidate in tailscale_candidates() {
        if candidate.is_absolute() && !candidate.exists() {
            continue;
        }
        match tokio::time::timeout(timeout, Command::new(&candidate).no_window().args(args).kill_on_drop(true).output()).await {
            Ok(Ok(output)) => return Some(output),
            Ok(Err(_)) => continue,
            Err(_) => return None,
        }
    }
    None
}

async fn tailscale(args: &[&str]) -> Option<String> {
    let output = tailscale_exec(args, Duration::from_secs(2)).await?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

async fn tailscale_status_raw() -> (bool, Option<Value>) {
    let Some(output) = tailscale_exec(&["status", "--json", "--peers=false"], Duration::from_secs(3)).await else {
        return (false, None);
    };
    let text = String::from_utf8_lossy(&output.stdout);
    (true, serde_json::from_str::<Value>(&text).ok())
}

async fn interfaces() -> Vec<IpAddr> {
    #[cfg(target_os = "windows")]
    {
        // PowerShell with the NetTCPIP module takes about 2 s to start on some PCs, so the usual 2 s limit
        // would drop the Tailscale address there.
        return output_within(
            "powershell.exe",
            &[
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Get-NetIPAddress | Where-Object { $_.AddressState -eq 'Preferred' } | Select-Object -ExpandProperty IPAddress",
            ],
            Duration::from_secs(10),
        )
        .await
        .map(|text| text.lines().filter_map(|line| line.trim().parse().ok()).collect())
        .unwrap_or_default();
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Some(text) = output("ip", &["-j", "address", "show", "up"]).await
            && let Ok(value) = serde_json::from_str::<Value>(&text)
        {
            return linux_addresses(&value);
        }
        let text = match output("ifconfig", &[]).await {
            Some(text) => Some(text),
            None => output("/sbin/ifconfig", &[]).await,
        };
        text.map(|text| ifconfig_addresses(&text)).unwrap_or_default()
    }
}

#[cfg(any(not(target_os = "windows"), test))]
fn linux_addresses(value: &Value) -> Vec<IpAddr> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter(|interface| interface["flags"].as_array().is_some_and(|flags| flags.iter().any(|flag| flag == "UP")))
        .flat_map(|interface| interface["addr_info"].as_array().into_iter().flatten())
        .filter(|address| address["tentative"] != true && address["dadfailed"] != true && address["deprecated"] != true)
        .filter_map(|address| address["local"].as_str()?.parse().ok())
        .collect()
}

#[cfg(any(not(target_os = "windows"), test))]
fn ifconfig_addresses(text: &str) -> Vec<IpAddr> {
    let mut up = false;
    let mut addresses = vec![];
    for line in text.lines() {
        if !line.starts_with(char::is_whitespace) {
            up = line
                .split_once('<')
                .and_then(|(_, flags)| flags.split_once('>'))
                .is_some_and(|(flags, _)| flags.split(',').any(|flag| flag == "UP"));
        }
        if !up || line.contains("tentative") || line.contains("deprecated") {
            continue;
        }
        let mut words = line.split_whitespace();
        if matches!(words.next(), Some("inet" | "inet6"))
            && let Some(ip) = words.next().and_then(|word| word.parse().ok())
        {
            addresses.push(ip);
        }
    }
    addresses
}

/// The 198.18.0.0/15 benchmarking range, which TUN-mode proxy and VPN clients
/// commonly use as a fake-IP pool. Such an address belongs to the tunnel, not
/// to a network another device can reach this machine on, so discovery never
/// advertises it. An address the user explicitly configured is handled by the
/// caller, not here.
pub(crate) fn is_tunnel_fake_ip(ip: std::net::Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 198 && (o[1] & 0xfe) == 18
}

fn usable(ip: IpAddr) -> bool {
    if ip.is_unspecified() || ip.is_multicast() {
        return false;
    }
    match ip {
        IpAddr::V4(ip) => !ip.is_link_local() && !ip.is_broadcast() && !is_tunnel_fake_ip(ip) && ip.octets()[0] != 0,
        IpAddr::V6(ip) => !ip.is_unicast_link_local() && ip.to_ipv4_mapped().is_none(),
    }
}

fn listens_on(bound: SocketAddr, ip: IpAddr) -> bool {
    // Do not assume that an IPv6 wildcard listener accepts IPv4 on every OS.
    bound.ip() == ip || (bound.ip().is_unspecified() && bound.is_ipv4() == ip.is_ipv4())
}

fn proxy_matches(proxy: &str, bound: SocketAddr) -> bool {
    let candidate = if let Ok(port) = proxy.parse::<u16>() {
        format!("http://127.0.0.1:{port}")
    } else if !proxy.contains("://") {
        format!("http://{proxy}")
    } else {
        proxy.to_owned()
    };
    let Ok(base) = koko_client::address::http_base(&candidate) else {
        return false;
    };
    if candidate.strip_prefix("http://").is_none_or(|authority| authority.trim_end_matches('/').contains('/')) {
        return false;
    }
    // Serve must target this listener, with no upstream path rewrite or TLS.
    let targets = [bound.ip().to_string(), "127.0.0.1".into(), "::1".into(), "localhost".into()];
    targets.iter().any(|host| {
        let ips: Vec<IpAddr> = if host == "localhost" {
            vec!["127.0.0.1".parse().unwrap(), "::1".parse().unwrap()]
        } else {
            host.parse().ok().into_iter().collect()
        };
        let host = if host.contains(':') { format!("[{host}]") } else { host.clone() };
        ips.into_iter().any(|ip| !ip.is_unspecified() && listens_on(bound, ip))
            && koko_client::address::http_base(&format!("http://{host}:{}", bound.port())).is_ok_and(|expected| base == expected)
    })
}

fn serve_endpoints_with_ports(config: &Value, bound: SocketAddr, dns_name: &str) -> Vec<(u16, String)> {
    let mut endpoints = vec![];
    if let Some(web) = config["Web"].as_object() {
        for (host_port, server) in web {
            let Some((host, port)) = host_port.rsplit_once(':') else {
                continue;
            };
            let Ok(parsed_port) = port.parse::<u16>() else {
                continue;
            };
            if !host.eq_ignore_ascii_case(dns_name) {
                continue;
            }
            if config["TCP"][port]["HTTPS"] != true {
                continue;
            }
            // Root proxies cover all Koko HTTP routes and WebSocket upgrades.
            // Custom mounts require an explicit --advertise-url.
            if server["Handlers"]["/"]["Proxy"].as_str().is_some_and(|proxy| proxy_matches(proxy, bound)) {
                let port_suffix = if parsed_port == 443 { String::new() } else { format!(":{parsed_port}") };
                endpoints.push((parsed_port, format!("wss://{host}{port_suffix}/ws")));
            }
        }
    }
    if let Some(foreground) = config["Foreground"].as_object() {
        for child in foreground.values() {
            // Foreground configs cannot themselves contain another Foreground.
            let mut child = child.clone();
            if let Some(object) = child.as_object_mut() {
                object.remove("Foreground");
            }
            endpoints.extend(serve_endpoints_with_ports(&child, bound, dns_name));
        }
    }
    endpoints
}

fn serve_endpoints(config: &Value, bound: SocketAddr, dns_name: &str) -> Vec<String> {
    serve_endpoints_with_ports(config, bound, dns_name).into_iter().map(|(_, url)| url).collect()
}

fn collect(bound: SocketAddr, mut interfaces: Vec<IpAddr>, status: &Value, serve: &Value) -> Vec<String> {
    let running = status["BackendState"] == "Running" && status["Self"]["Online"] == true;
    let mut out = vec![];
    let dns = if running { status["Self"]["DNSName"].as_str().unwrap_or("").trim_end_matches('.') } else { "" };
    if running && !dns.is_empty() {
        out.extend(serve_endpoints(serve, bound, dns));
    }
    // Userspace Tailscale addresses are not host interfaces. Only use the IP
    // route if interface enumeration confirms it is bound by this daemon.
    if bound.ip().is_unspecified() {
        interfaces.push(if bound.is_ipv4() { "127.0.0.1".parse().unwrap() } else { "::1".parse().unwrap() });
    } else {
        interfaces.push(bound.ip());
    }
    let tailscale_ips: Vec<IpAddr> = if running {
        status["TailscaleIPs"]
            .as_array()
            .or_else(|| status["Self"]["TailscaleIPs"].as_array())
            .into_iter()
            .flatten()
            .filter_map(|value| value.as_str()?.parse().ok())
            .collect()
    } else {
        vec![]
    };
    interfaces.retain(|ip| usable(*ip) && listens_on(bound, *ip));
    interfaces.sort_by_key(|ip| (ip.is_loopback(), !tailscale_ips.contains(ip), ip.is_ipv6(), *ip));
    interfaces.dedup();
    let magic_dns_enabled = running
        && !dns.is_empty()
        && status["CurrentTailnet"]["MagicDNSEnabled"].as_bool().unwrap_or(true)
        && interfaces.iter().any(|ip| tailscale_ips.contains(ip));
    if magic_dns_enabled {
        out.push(format!("ws://{dns}:{}/ws", bound.port()));
    }
    out.extend(interfaces.into_iter().map(|ip| format!("ws://{}/ws", SocketAddr::new(ip, bound.port()))));
    out
}

/// Run on explicit pairing requests so network changes are picked up without
/// restarting the daemon, and ordinary desktop boot never waits on discovery.
/// Listeners on a real network come before loopback so an invitation leads
/// with an address another device can use.
pub async fn endpoints(bounds: &[SocketAddr]) -> Vec<String> {
    let (interfaces, (_, status), serve) = tokio::join!(interfaces(), tailscale_status_raw(), tailscale(&["serve", "status", "--json"]));
    let status = status.unwrap_or(Value::Null);
    let serve = serve.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null);
    let mut ordered: Vec<SocketAddr> = bounds.to_vec();
    ordered.sort_by_key(|bound| bound.ip().is_loopback());
    let mut out: Vec<String> = vec![];
    for bound in ordered {
        for endpoint in collect(bound, interfaces.clone(), &status, &serve) {
            if !out.contains(&endpoint) {
                out.push(endpoint);
            }
        }
    }
    out.sort_by_key(|endpoint| !(endpoint.starts_with("wss://") || endpoint.starts_with("https://")));
    out
}

/// Called only when this device is not online. Never forward raw health messages or login URLs.
pub(crate) fn tailscale_problem(status: &Value) -> (koko_protocol::TailscaleIssue, &'static str) {
    use koko_protocol::TailscaleIssue::*;
    match status["BackendState"].as_str().unwrap_or_default() {
        "" => (Unresponsive, "Tailscale did not answer"),
        "NeedsLogin" => (SignIn, "Tailscale needs you to sign in"),
        "NeedsMachineAuth" => (Approval, "This computer needs approval from a Tailscale administrator"),
        "Stopped" => (Stopped, "Tailscale is turned off"),
        "Running" => (Offline, "Tailscale is connecting or offline"),
        "NoState" | "Starting" => {
            let unreachable = status["Health"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .any(|message| message.contains("Unable to connect to the Tailscale coordination server"));
            if unreachable {
                (Offline, "Tailscale cannot reach its server")
            } else if status["BackendState"] == "Starting" {
                (Starting, "Tailscale is starting")
            } else {
                (Unknown, "Tailscale is not ready yet")
            }
        }
        _ => (Unknown, "Koko could not confirm the Tailscale connection"),
    }
}

/// Inspect local Tailscale installation, sign-in, MagicDNS, HTTPS cert readiness, and Serve status.
pub fn parse_tailscale_access_info(
    installed: bool,
    status: Option<&Value>,
    serve: Option<&Value>,
    interfaces: &[IpAddr],
    bounds: &[SocketAddr],
    primary: SocketAddr,
) -> TailscaleAccessInfo {
    if !installed {
        return TailscaleAccessInfo {
            installed: false,
            detail: Some("Tailscale is not installed on this machine".into()),
            ..Default::default()
        };
    }
    let status = status.unwrap_or(&Value::Null);
    let backend_state = status["BackendState"].as_str().unwrap_or_default();
    let self_online = status["Self"]["Online"].as_bool().unwrap_or(false);
    let running = backend_state == "Running" && self_online;
    let detail = (!running).then(|| tailscale_problem(status).1.to_string());
    let dns_name = status["Self"]["DNSName"].as_str().map(|s| s.trim_end_matches('.')).filter(|s| !s.is_empty()).map(str::to_string);
    let magic_dns_enabled = match status["CurrentTailnet"]["MagicDNSEnabled"].as_bool() {
        Some(enabled) => enabled && dns_name.is_some(),
        None => dns_name.is_some(),
    };
    let https_certs_enabled = magic_dns_enabled
        && dns_name.as_deref().is_some_and(|dns| {
            status["CertDomains"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|value| value.as_str())
                .any(|domain| domain.trim_end_matches('.').eq_ignore_ascii_case(dns))
        });
    let ip = if running {
        status["TailscaleIPs"].as_array().or_else(|| status["Self"]["TailscaleIPs"].as_array()).and_then(|ips| {
            ips.iter().filter_map(|value| value.as_str()?.parse::<IpAddr>().ok()).find(|ip| ip.is_ipv4() && interfaces.contains(ip))
        })
    } else {
        None
    };
    let (serve_port, serve_url) = if running {
        if let (Some(dns), Some(serve_cfg)) = (dns_name.as_deref(), serve) {
            let mut check_bounds = vec![primary];
            for &bound in bounds {
                if !check_bounds.contains(&bound) {
                    check_bounds.push(bound);
                }
            }
            check_bounds
                .into_iter()
                .flat_map(|bound| serve_endpoints_with_ports(serve_cfg, bound, dns))
                .next()
                .map(|(port, url)| (Some(port), Some(url)))
                .unwrap_or((None, None))
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };
    TailscaleAccessInfo { installed: true, running, detail, ip, dns_name, magic_dns_enabled, https_certs_enabled, serve_url, serve_port }
}

pub async fn tailscale_access_info(bounds: &[SocketAddr], primary: SocketAddr) -> TailscaleAccessInfo {
    let (interfaces, (installed, status), serve) =
        tokio::join!(interfaces(), tailscale_status_raw(), tailscale(&["serve", "status", "--json"]));
    let serve = serve.and_then(|text| serde_json::from_str::<Value>(&text).ok());
    parse_tailscale_access_info(installed, status.as_ref(), serve.as_ref(), &interfaces, bounds, primary)
}

/// The Tailscale IPv4 address this host can bind: Tailscale must be running
/// and the address must belong to a real interface (userspace networking
/// mode has none).
pub async fn tailscale_ip() -> Option<IpAddr> {
    let (interfaces, (_, status)) = tokio::join!(interfaces(), tailscale_status_raw());
    let status = status?;
    if status["BackendState"] != "Running" {
        return None;
    }
    status["TailscaleIPs"]
        .as_array()
        .or_else(|| status["Self"]["TailscaleIPs"].as_array())?
        .iter()
        .filter_map(|value| value.as_str()?.parse::<IpAddr>().ok())
        .find(|ip| ip.is_ipv4() && interfaces.contains(ip))
}

fn occupied_serve_ports(config: &Value) -> HashSet<u16> {
    let mut ports = HashSet::new();
    if let Some(tcp) = config["TCP"].as_object() {
        for key in tcp.keys() {
            if let Ok(port) = key.parse::<u16>() {
                ports.insert(port);
            }
        }
    }
    if let Some(web) = config["Web"].as_object() {
        for host_port in web.keys() {
            if let Some((_, port_str)) = host_port.rsplit_once(':')
                && let Ok(port) = port_str.parse::<u16>()
            {
                ports.insert(port);
            }
        }
    }
    if let Some(foreground) = config["Foreground"].as_object() {
        for child in foreground.values() {
            ports.extend(occupied_serve_ports(child));
        }
    }
    ports
}

fn serve_port_proxy_target(config: &Value, dns_name: &str, port: u16) -> Option<String> {
    let suffix = format!(":{port}");
    if let Some(web) = config["Web"].as_object() {
        for (host_port, server) in web {
            if let Some(host) = host_port.strip_suffix(&suffix)
                && host.eq_ignore_ascii_case(dns_name)
                && let Some(proxy) = server["Handlers"]["/"]["Proxy"].as_str()
            {
                return Some(proxy.to_string());
            }
        }
    }
    if let Some(foreground) = config["Foreground"].as_object() {
        for child in foreground.values() {
            if let Some(found) = serve_port_proxy_target(child, dns_name, port) {
                return Some(found);
            }
        }
    }
    None
}

fn loopback_proxy_target(proxy: &str) -> Option<(&'static str, u16)> {
    if let Ok(port) = proxy.parse::<u16>() {
        return Some(("127.0.0.1", port));
    }
    let candidate = if !proxy.contains("://") { format!("http://{proxy}") } else { proxy.to_owned() };
    let url = reqwest::Url::parse(&candidate).ok()?;
    if url.scheme() != "http" {
        return None;
    }
    let host = url.host_str()?.trim_matches(['[', ']']);
    let addr_host = if host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1" {
        "127.0.0.1"
    } else if host == "::1" {
        "::1"
    } else {
        return None;
    };
    Some((addr_host, url.port_or_known_default()?))
}

async fn is_dead_loopback_target(target: &str, primary: SocketAddr) -> bool {
    let Some((host, port)) = loopback_proxy_target(target) else {
        return false;
    };
    if port == primary.port() {
        return true;
    }
    let probe = tokio::time::timeout(Duration::from_millis(300), tokio::net::TcpStream::connect((host, port))).await;
    matches!(probe, Ok(Err(_)))
}

fn pick_serve_port(
    serve_config: &Value,
    bound: SocketAddr,
    dns_name: &str,
    preferred_port: Option<u16>,
    preferred_target_dead: bool,
) -> Result<(u16, bool)> {
    let existing = serve_endpoints_with_ports(serve_config, bound, dns_name);
    if let Some(pref) = preferred_port
        && existing.iter().any(|(port, _)| *port == pref)
    {
        return Ok((pref, true));
    }
    if let Some((first_port, _)) = existing.first() {
        return Ok((*first_port, true));
    }
    let occupied = occupied_serve_ports(serve_config);
    if let Some(pref) = preferred_port
        && (!occupied.contains(&pref) || preferred_target_dead)
    {
        return Ok((pref, false));
    }
    if !occupied.contains(&443) {
        return Ok((443, false));
    }
    for &port in SERVE_FALLBACK_PORTS {
        if !occupied.contains(&port) {
            return Ok((port, false));
        }
    }
    bail!("No free HTTPS port is available for Tailscale Serve (443 and 8443-8449, 10000 are all in use).")
}

fn serve_upstream_target(primary: SocketAddr) -> String {
    if primary.ip().is_loopback() || (primary.ip().is_unspecified() && primary.is_ipv4()) {
        format!("http://127.0.0.1:{}", primary.port())
    } else if primary.ip().is_unspecified() && primary.is_ipv6() {
        format!("http://[::1]:{}", primary.port())
    } else {
        format!("http://{primary}")
    }
}

fn format_serve_error(output: &std::process::Output) -> anyhow::Error {
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let combined = match (stdout.is_empty(), stderr.is_empty()) {
        (false, false) => format!("{stderr}\n{stdout}"),
        (true, false) => stderr,
        (false, true) => stdout,
        (true, true) => "tailscale serve exited without details".to_string(),
    };
    let lower = combined.to_ascii_lowercase();
    if lower.contains("operator") || lower.contains("access denied") || lower.contains("permission denied") {
        anyhow::anyhow!(
            "Tailscale Serve could not be configured automatically: {combined}. Run \"sudo tailscale set --operator=$USER\" or switch to MagicDNS WS."
        )
    } else {
        anyhow::anyhow!("Tailscale Serve failed: {combined}")
    }
}

/// Automatically configure `tailscale serve` for `primary` on a free HTTPS port without overwriting
/// existing services on `:443` or any other live port. Returns `(port, wss_url, managed_by_koko)`.
pub async fn enable_tailscale_serve(primary: SocketAddr, preferred_port: Option<u16>) -> Result<(u16, String, bool)> {
    let (interfaces, (installed, status), serve_text) =
        tokio::join!(interfaces(), tailscale_status_raw(), tailscale(&["serve", "status", "--json"]));
    let serve_cfg = serve_text.as_deref().and_then(|text| serde_json::from_str::<Value>(text).ok()).unwrap_or(Value::Null);
    let info = parse_tailscale_access_info(installed, status.as_ref(), Some(&serve_cfg), &interfaces, &[primary], primary);
    if !info.installed {
        bail!("Tailscale is not installed on this machine.");
    }
    if !info.running {
        bail!("{}", info.detail.as_deref().unwrap_or("Tailscale is not running on this machine."));
    }
    let Some(dns) = info.dns_name.filter(|_| info.magic_dns_enabled) else {
        bail!("MagicDNS is not enabled on your tailnet. Enable MagicDNS in Tailscale DNS settings, or switch to Tailscale IP.");
    };
    if !info.https_certs_enabled {
        bail!(
            "HTTPS Certificates are not enabled on your tailnet. Enable MagicDNS and HTTPS Certificates in Tailscale DNS settings, or switch to MagicDNS WS."
        );
    }
    let preferred_target_dead = match preferred_port.and_then(|port| serve_port_proxy_target(&serve_cfg, &dns, port)) {
        Some(target) => is_dead_loopback_target(&target, primary).await,
        None => false,
    };
    let (port, already_configured) = pick_serve_port(&serve_cfg, primary, &dns, preferred_port, preferred_target_dead)?;
    let wss_url = if port == 443 { format!("wss://{dns}/ws") } else { format!("wss://{dns}:{port}/ws") };
    if already_configured {
        return Ok((port, wss_url, preferred_port == Some(port)));
    }

    let https_flag = format!("--https={port}");
    let target = serve_upstream_target(primary);
    let mut output = tailscale_exec(&["serve", "--bg", "--yes", &https_flag, &target], Duration::from_secs(15))
        .await
        .context("Timed out running `tailscale serve`")?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        if stderr.contains("flag provided but not defined") && stderr.contains("yes") {
            output = tailscale_exec(&["serve", "--bg", &https_flag, &target], Duration::from_secs(15))
                .await
                .context("Timed out running `tailscale serve`")?;
        }
    }
    if !output.status.success() {
        return Err(format_serve_error(&output));
    }
    Ok((port, wss_url, true))
}

/// Remove a Koko-managed `tailscale serve` HTTPS port if it still points at `primary` or a dead local
/// daemon port; never removes a live foreign service.
pub async fn disable_tailscale_serve(primary: SocketAddr, port: u16) -> Result<()> {
    let ((installed, status), serve_text) = tokio::join!(tailscale_status_raw(), tailscale(&["serve", "status", "--json"]));
    if !installed {
        return Ok(());
    }
    let Some(serve_cfg) = serve_text.as_deref().and_then(|text| serde_json::from_str::<Value>(text).ok()) else {
        return Ok(());
    };
    let info = parse_tailscale_access_info(installed, status.as_ref(), Some(&serve_cfg), &[], &[primary], primary);
    if !info.running {
        return Ok(());
    }
    let Some(dns) = info.dns_name else {
        return Ok(());
    };
    let Some(target) = serve_port_proxy_target(&serve_cfg, &dns, port) else {
        return Ok(());
    };
    if !proxy_matches(&target, primary) && !is_dead_loopback_target(&target, primary).await {
        return Ok(());
    }
    let https_flag = format!("--https={port}");
    let output =
        tailscale_exec(&["serve", &https_flag, "off"], Duration::from_secs(10)).await.context("Timed out running `tailscale serve off`")?;
    if !output.status.success() {
        return Err(format_serve_error(&output));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn status() -> Value {
        json!({"BackendState":"Running", "Self":{"Online":true,"DNSName":"vps.example.ts.net."}, "TailscaleIPs":["100.101.102.103"]})
    }
    fn serve(port: u16) -> Value {
        json!({"TCP":{"443":{"HTTPS":true}}, "Web":{"vps.example.ts.net:443":{"Handlers":{"/":{"Proxy":format!("http://127.0.0.1:{port}")}}}}})
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn missing_or_stalled_discovery_tools_do_not_block_pairing() {
        assert!(output("koko-nonexistent-discovery-test-command", &[]).await.is_none());
        assert!(output("sh", &["-c", "exec sleep 10"]).await.is_none());
    }

    #[test]
    fn loopback_only_never_advertises_public_or_tailscale_interfaces() {
        let ips = vec!["203.0.113.4".parse().unwrap(), "100.101.102.103".parse().unwrap()];
        assert_eq!(collect("127.0.0.1:4173".parse().unwrap(), ips, &status(), &Value::Null), ["ws://127.0.0.1:4173/ws"]);
    }
    #[test]
    fn prefers_matching_https_serve_and_rejects_unrelated_proxies() {
        let bound = "127.0.0.1:4173".parse().unwrap();
        assert_eq!(collect(bound, vec![], &status(), &serve(4173)), ["wss://vps.example.ts.net/ws", "ws://127.0.0.1:4173/ws"]);
        assert_eq!(collect(bound, vec![], &status(), &serve(9999)), ["ws://127.0.0.1:4173/ws"]);
        let mut offline = status();
        offline["BackendState"] = json!("Stopped");
        assert_eq!(collect(bound, vec![], &offline, &serve(4173)), ["ws://127.0.0.1:4173/ws"]);
    }
    #[test]
    fn wildcard_includes_public_and_private_addresses_with_tailscale_first() {
        let ips =
            ["203.0.113.4", "100.101.102.103", "192.168.1.2", "169.254.1.1", "::1", "203.0.113.4"].map(|ip| ip.parse().unwrap()).to_vec();
        assert_eq!(
            collect("0.0.0.0:4199".parse().unwrap(), ips, &status(), &Value::Null),
            [
                "ws://vps.example.ts.net:4199/ws",
                "ws://100.101.102.103:4199/ws",
                "ws://192.168.1.2:4199/ws",
                "ws://203.0.113.4:4199/ws",
                "ws://127.0.0.1:4199/ws",
            ]
        );
    }
    #[test]
    fn tunnel_fake_ip_addresses_are_never_discovered() {
        // Alongside LAN and tailnet interfaces, the invitation leads with a
        // reachable address and never lists the tunnel address.
        let ips = ["198.18.0.1", "198.19.255.254", "192.168.1.2", "100.101.102.103"].map(|ip| ip.parse().unwrap()).to_vec();
        assert_eq!(
            collect("0.0.0.0:4199".parse().unwrap(), ips, &status(), &Value::Null),
            ["ws://vps.example.ts.net:4199/ws", "ws://100.101.102.103:4199/ws", "ws://192.168.1.2:4199/ws", "ws://127.0.0.1:4199/ws",]
        );
        // With only a tunnel address besides loopback, nothing in the range
        // is advertised; the remaining reachable address is loopback.
        let ips = vec!["198.18.4.5".parse().unwrap()];
        assert_eq!(collect("0.0.0.0:4199".parse().unwrap(), ips, &Value::Null, &Value::Null), ["ws://127.0.0.1:4199/ws"]);
        // Even a listener bound to the tunnel address itself is not
        // advertised by discovery; only explicit configuration may name it.
        assert!(collect("198.18.4.5:4199".parse().unwrap(), vec![], &Value::Null, &Value::Null).is_empty());
        // The neighbouring addresses outside /15 stay usable.
        assert!(usable("198.17.0.1".parse().unwrap()));
        assert!(usable("198.20.0.1".parse().unwrap()));
    }
    #[test]
    fn specific_binding_and_ipv6_are_preserved() {
        assert_eq!(collect("[2001:db8::1]:4173".parse().unwrap(), vec![], &Value::Null, &Value::Null), ["ws://[2001:db8::1]:4173/ws"]);
        let ips = ["192.168.1.2", "100.101.102.103"].map(|ip| ip.parse().unwrap()).to_vec();
        assert_eq!(
            collect("100.101.102.103:4173".parse().unwrap(), ips, &status(), &serve(4173)),
            ["ws://vps.example.ts.net:4173/ws", "ws://100.101.102.103:4173/ws"]
        );
    }
    #[test]
    fn magic_dns_disabled_omits_hostname_ws_endpoint() {
        let mut disabled = status();
        disabled["CurrentTailnet"] = json!({"MagicDNSEnabled": false});
        let ips = ["100.101.102.103"].map(|ip| ip.parse().unwrap()).to_vec();
        assert_eq!(collect("100.101.102.103:4173".parse().unwrap(), ips, &disabled, &Value::Null), ["ws://100.101.102.103:4173/ws"]);
    }
    #[test]
    fn access_info_parses_install_login_magic_dns_https_certs_and_serve_ports() {
        let primary: SocketAddr = "127.0.0.1:4173".parse().unwrap();
        let ips: Vec<IpAddr> = vec!["100.101.102.103".parse().unwrap()];

        let missing = parse_tailscale_access_info(false, None, None, &ips, &[primary], primary);
        assert!(!missing.installed);
        assert_eq!(missing.detail.as_deref(), Some("Tailscale is not installed on this machine"));

        let stopped = parse_tailscale_access_info(true, Some(&json!({"BackendState": "NeedsLogin"})), None, &ips, &[primary], primary);
        assert!(stopped.installed && !stopped.running);
        assert_eq!(stopped.detail.as_deref(), Some("Tailscale needs you to sign in"));

        let full_status = json!({
            "BackendState": "Running",
            "Self": {"Online": true, "DNSName": "7prox.tail910c92.ts.net."},
            "TailscaleIPs": ["100.101.102.103"],
            "CurrentTailnet": {"MagicDNSEnabled": true},
            "CertDomains": ["7prox.tail910c92.ts.net"]
        });
        let custom_serve = json!({
            "TCP": {"443": {"HTTPS": true}, "8443": {"HTTPS": true}},
            "Web": {
                "7prox.tail910c92.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3773"}}},
                "7prox.tail910c92.ts.net:8443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:4173"}}}
            }
        });
        let ready = parse_tailscale_access_info(true, Some(&full_status), Some(&custom_serve), &ips, &[primary], primary);
        assert!(ready.installed && ready.running && ready.magic_dns_enabled && ready.https_certs_enabled);
        assert_eq!(ready.dns_name.as_deref(), Some("7prox.tail910c92.ts.net"));
        assert_eq!(ready.ip, Some("100.101.102.103".parse().unwrap()));
        assert_eq!(ready.serve_port, Some(8443));
        assert_eq!(ready.serve_url.as_deref(), Some("wss://7prox.tail910c92.ts.net:8443/ws"));

        let mut no_certs = full_status.clone();
        no_certs["CertDomains"] = json!([]);
        let parsed_no_certs = parse_tailscale_access_info(true, Some(&no_certs), None, &ips, &[primary], primary);
        assert!(parsed_no_certs.magic_dns_enabled && !parsed_no_certs.https_certs_enabled);
    }
    #[test]
    fn pick_serve_port_preserves_existing_443_and_chooses_first_free_fallback() {
        let primary: SocketAddr = "127.0.0.1:4173".parse().unwrap();
        let dns = "7prox.tail910c92.ts.net";
        assert_eq!(pick_serve_port(&Value::Null, primary, dns, None, false).unwrap(), (443, false));

        let occupied_443 = json!({
            "TCP": {"443": {"HTTPS": true}},
            "Web": {"7prox.tail910c92.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3773"}}}}
        });
        assert_eq!(pick_serve_port(&occupied_443, primary, dns, None, false).unwrap(), (8443, false));

        let with_koko_8443 = json!({
            "TCP": {"443": {"HTTPS": true}, "8443": {"HTTPS": true}},
            "Web": {
                "7prox.tail910c92.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3773"}}},
                "7prox.tail910c92.ts.net:8443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:4173"}}}
            }
        });
        assert_eq!(pick_serve_port(&with_koko_8443, primary, dns, Some(8443), false).unwrap(), (8443, true));

        let dead_koko_8443 = json!({
            "TCP": {"443": {"HTTPS": true}, "8443": {"HTTPS": true}},
            "Web": {
                "7prox.tail910c92.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3773"}}},
                "7prox.tail910c92.ts.net:8443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:4999"}}}
            }
        });
        assert_eq!(pick_serve_port(&dead_koko_8443, primary, dns, Some(8443), true).unwrap(), (8443, false));
        assert_eq!(pick_serve_port(&dead_koko_8443, primary, dns, Some(8443), false).unwrap(), (8444, false));
    }
    #[test]
    fn parsers_ignore_down_tentative_and_malformed_addresses() {
        let linux = json!([
            {"flags":["UP"], "addr_info":[{"local":"203.0.113.4"},{"local":"2001:db8::1"},{"local":"192.168.1.3","tentative":true}]},
            {"flags":[],"addr_info":[{"local":"192.168.1.2"}]}
        ]);
        assert_eq!(linux_addresses(&linux), ["203.0.113.4".parse::<IpAddr>().unwrap(), "2001:db8::1".parse().unwrap()]);
        assert_eq!(
            ifconfig_addresses(
                "en0: flags=8863<UP,BROADCAST,RUNNING>\n\tinet 192.168.1.2 netmask 0xffffff00\n\tinet6 fe80::1%en0 prefixlen 64\nen1: flags=2<BROADCAST>\n\tinet 10.0.0.1 netmask 0xffffff00"
            ),
            ["192.168.1.2".parse::<IpAddr>().unwrap()]
        );
    }
    #[test]
    fn foreground_serve_is_supported_but_custom_mounts_and_paths_are_not_guessed() {
        let bound = "127.0.0.1:4173".parse().unwrap();
        assert_eq!(
            serve_endpoints(&json!({"Foreground":{"session":serve(4173)}}), bound, "vps.example.ts.net"),
            ["wss://vps.example.ts.net/ws"]
        );
        let mut config = serve(4173);
        config["Web"]["vps.example.ts.net:443"]["Handlers"]["/"]["Proxy"] = json!("http://127.0.0.1:4173/other");
        assert!(serve_endpoints(&config, bound, "vps.example.ts.net").is_empty());
    }
}

//! Human-readable pairing output shared by the headless daemon and CLI.

use anyhow::Result;
use koko_protocol::methods::PairingCreateResult;
use serde::Serialize;
use std::net::IpAddr;
use url::Url;

#[derive(Debug, Serialize)]
pub struct PairingAddress {
    pub address: String,
    pub kind: &'static str,
    pub invitation: String,
}

#[derive(Debug, Serialize)]
pub struct PairingReport {
    pub code: String,
    pub expires_at: chrono::DateTime<chrono::Utc>,
    /// The host identity the invitation carries. A joining desktop or phone compares it with the
    /// `environment_id` the host answers `POST /pair` with and refuses a mismatch.
    pub environment_id: String,
    pub addresses: Vec<PairingAddress>,
    /// Follows the invitation with `access.pairing.status`; absent from older daemons.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pairing_id: Option<String>,
    /// A device that uses the code only asks to join; the host approves or rejects it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub require_approval: bool,
}

/// What `render_with` draws besides the code and addresses.
#[derive(Debug, Clone, Copy)]
pub struct RenderOptions {
    /// Draw the invitation as a terminal QR code. Callers pass `false` when output is not a
    /// terminal, so logs and pipes get text only.
    pub qr: bool,
}

const LOCAL_ONLY: &str = "Local only / SSH tunnel";

fn kind(url: &Url) -> &'static str {
    let host = url.host_str().unwrap_or("").trim_matches(['[', ']']);
    if host == "localhost" || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback()) {
        return LOCAL_ONLY;
    }
    if url.scheme() == "https" {
        return "HTTPS";
    }
    if host.to_ascii_lowercase().ends_with(".ts.net") {
        return "Tailscale MagicDNS";
    }
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) if ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1]) => "Private overlay (Tailscale / CGNAT)",
        Ok(IpAddr::V4(ip)) if ip.is_private() => "Private network",
        // Discovery never advertises the tunnel fake-IP range, so one here
        // was explicitly configured as the advertised address.
        Ok(IpAddr::V4(ip)) if ip.octets()[0] == 198 && (ip.octets()[1] & 0xfe) == 18 => "Configured tunnel address",
        Ok(IpAddr::V6(ip)) if ip.segments()[0] == 0xfd7a && ip.segments()[1] == 0x115c && ip.segments()[2] == 0xa1e0 => "Tailscale",
        Ok(IpAddr::V6(ip)) if ip.is_unique_local() => "Private network",
        Ok(_) => "Public interface — use HTTPS or an encrypted tunnel",
        Err(_) => "Configured address — use HTTPS or an encrypted tunnel",
    }
}

impl PairingReport {
    pub fn new(pairing: &PairingCreateResult, environment_id: &str) -> Result<Self> {
        let mut addresses = Vec::new();
        for endpoint in &pairing.endpoints {
            let address = crate::address::http_base(endpoint)?;
            if addresses.iter().any(|item: &PairingAddress| item.address == address) {
                continue;
            }
            let kind = kind(&Url::parse(&address)?);
            let mut invitation = Url::parse("koko://pair")?;
            invitation
                .query_pairs_mut()
                .append_pair("url", &crate::address::normalize(endpoint)?)
                .append_pair("code", &pairing.code)
                .append_pair("environment", environment_id);
            addresses.push(PairingAddress { address, kind, invitation: invitation.into() });
        }
        Ok(Self {
            code: pairing.code.clone(),
            expires_at: pairing.expires_at,
            environment_id: environment_id.into(),
            addresses,
            pairing_id: pairing.pairing_id.map(|id| id.to_string()),
            require_approval: pairing.require_approval,
        })
    }

    /// The invitation another device should scan: the first address that is
    /// not this machine's own loopback.
    pub fn remote(&self) -> Option<&PairingAddress> {
        self.addresses.iter().find(|item| item.kind != LOCAL_ONLY)
    }

    pub fn render(&self) -> String {
        self.render_with(RenderOptions { qr: true })
    }

    pub fn render_with(&self, options: RenderOptions) -> String {
        use std::fmt::Write;
        let mut out = String::new();
        writeln!(out, "\nPair a device\n").unwrap();
        writeln!(out, "Pairing code: {}", self.code).unwrap();
        writeln!(out, "Use once before {} (10 minutes).", self.expires_at.format("%Y-%m-%d %H:%M:%S UTC")).unwrap();
        writeln!(out, "Host identity: {}", self.environment_id).unwrap();
        writeln!(out, "The invitation carries this identity, and the joining device refuses a host that answers with another.").unwrap();
        if self.require_approval {
            writeln!(out, "A device that uses the code gets no access until you approve it on this host.").unwrap();
        }
        writeln!(out).unwrap();
        if let Some(remote) = self.remote() {
            match qr_text(&remote.invitation) {
                Ok(qr) if options.qr => {
                    writeln!(out, "Scan with the Koko mobile app, or open the invitation below on another device.\n").unwrap();
                    writeln!(out, "{qr}").unwrap();
                }
                _ => writeln!(out, "Open the invitation below on another device.\n").unwrap(),
            }
        }
        writeln!(out, "On your desktop, choose Switch environment → Add environment.").unwrap();
        writeln!(out, "Paste an address and the code, or paste its complete invitation.\n").unwrap();
        for item in &self.addresses {
            writeln!(out, "{}\n  Address: {}\n  Invitation: {}\n", item.kind, item.address, item.invitation).unwrap();
        }
        if self.remote().is_none() {
            writeln!(out, "No remote address detected. Loopback addresses reach this server only through an SSH tunnel.").unwrap();
            writeln!(out, "Run `koko pair --tailscale` to also listen on this machine's Tailscale address,").unwrap();
            writeln!(out, "or configure Tailscale Serve or an HTTPS proxy, then create a new invitation.").unwrap();
            writeln!(out, "For a custom proxy address, use --advertise-url when starting kokod.\n").unwrap();
        }
        writeln!(out, "Detected addresses still depend on your firewall and the receiving device's network.").unwrap();
        writeln!(out, "Pairing does not open ports or configure a proxy. Keep the daemon running.").unwrap();
        out
    }
}

/// The invitation as a QR code drawn with half-block characters, two
/// modules per terminal row, with a quiet zone so camera apps lock on.
pub fn qr_text(text: &str) -> Result<String> {
    let code = qrcode::QrCode::new(text.as_bytes())?;
    Ok(code.render::<qrcode::render::unicode::Dense1x2>().quiet_zone(true).build())
}

/// The invitation as an SVG QR code with a quiet zone and no fixed size, so
/// the desktop can scale it with the dialog. Colors are swapped in by the
/// caller's stylesheet through `currentColor` on the dark modules.
pub fn qr_svg(text: &str) -> Result<String> {
    use qrcode::render::svg;
    let code = qrcode::QrCode::new(text.as_bytes())?;
    let svg = code
        .render::<svg::Color>()
        .quiet_zone(true)
        .min_dimensions(0, 0)
        .dark_color(svg::Color("currentColor"))
        .light_color(svg::Color("transparent"))
        .build();
    Ok(strip_fixed_size(&svg))
}

/// Drop the crate's fixed `width`/`height` attributes; the `viewBox` already
/// carries the geometry, so the drawing scales with its container.
fn strip_fixed_size(svg: &str) -> String {
    let Some((head, rest)) = svg.split_once(" width=\"") else { return svg.to_owned() };
    let Some((_, after_width)) = rest.split_once('"') else { return svg.to_owned() };
    let Some(after_height) = after_width.strip_prefix(" height=\"").and_then(|tail| tail.split_once('"')).map(|(_, tail)| tail) else {
        return svg.to_owned();
    };
    format!("{head}{after_height}")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn qr_renders_the_invitation_in_both_forms() {
        let text = "koko://pair?url=ws%3A%2F%2F100.64.1.2%3A4173%2Fws&code=123456&environment=env";
        let unicode = qr_text(text).unwrap();
        assert!(unicode.lines().count() > 10);
        let svg = qr_svg(text).unwrap();
        assert!(svg.starts_with("<?xml") || svg.starts_with("<svg"));
        assert!(svg.contains("viewBox") && svg.contains("currentColor"));
        let root = svg.split_once("<svg").and_then(|(_, rest)| rest.split_once('>')).map(|(tag, _)| tag).unwrap();
        assert!(root.contains("viewBox") && !root.contains(" width=\"") && !root.contains(" height=\""), "{root}");
    }
    #[test]
    fn invitations_preserve_identity_code_ipv6_and_proxy_paths() {
        let pairing = PairingCreateResult {
            code: "000123".into(),
            expires_at: chrono::Utc::now(),
            endpoints: vec!["wss://vps.example/koko/ws".into(), "ws://[2001:db8::1]:4173/ws".into()],
            pairing_id: None,
            require_approval: false,
        };
        let report = PairingReport::new(&pairing, "environment-one").unwrap();
        assert_eq!(report.addresses[0].address, "https://vps.example/koko");
        assert_eq!(report.addresses[1].address, "http://[2001:db8::1]:4173");
        let url = Url::parse(&report.addresses[0].invitation).unwrap();
        let query: std::collections::HashMap<_, _> = url.query_pairs().collect();
        assert_eq!(query["code"], "000123");
        assert_eq!(query["environment"], "environment-one");
        assert_eq!(query["url"], pairing.endpoints[0]);
        assert!(!report.render().contains("No remote address detected"));
        assert_eq!(report.remote().unwrap().address, "https://vps.example/koko");
        assert!(report.render().contains("Scan with the Koko mobile app"));
    }
    #[test]
    fn magic_dns_and_serve_endpoints_get_descriptive_kinds() {
        let pairing = PairingCreateResult {
            code: "654321".into(),
            expires_at: chrono::Utc::now(),
            endpoints: vec![
                "wss://host.tail.ts.net:8443/ws".into(),
                "ws://host.tail.ts.net:4173/ws".into(),
                "ws://100.64.0.1:4173/ws".into(),
            ],
            pairing_id: None,
            require_approval: false,
        };
        let report = PairingReport::new(&pairing, "env").unwrap();
        assert_eq!(report.addresses[0].kind, "HTTPS");
        assert_eq!(report.addresses[1].kind, "Tailscale MagicDNS");
        assert_eq!(report.addresses[2].kind, "Private overlay (Tailscale / CGNAT)");
    }
    #[test]
    fn local_only_output_explains_next_step_and_never_claims_remote_access() {
        let pairing = PairingCreateResult {
            code: "123456".into(),
            expires_at: chrono::Utc::now(),
            endpoints: vec!["ws://127.0.0.1:4173/ws".into()],
            pairing_id: None,
            require_approval: false,
        };
        let output = PairingReport::new(&pairing, "host").unwrap().render();
        assert!(output.contains("No remote address detected"));
        assert!(output.contains("SSH tunnel"));
        assert!(output.contains("--tailscale"));
        assert!(!output.contains("Scan with"));
        assert!(output.contains("UTC"));
    }
    #[test]
    fn headless_output_shows_the_identity_the_device_checks_and_can_leave_out_the_qr() {
        let pairing = PairingCreateResult {
            code: "246810".into(),
            expires_at: chrono::Utc::now(),
            endpoints: vec!["ws://100.64.0.9:4173/ws".into()],
            pairing_id: Some("9a1f2b3c-0000-4000-8000-000000000001".parse().unwrap()),
            require_approval: false,
        };
        let report = PairingReport::new(&pairing, "env-headless").unwrap();
        // The identity printed is the one in the invitation, which the joining device compares with the host's answer.
        let invitation = Url::parse(&report.addresses[0].invitation).unwrap();
        let environment = invitation.query_pairs().find(|(key, _)| key == "environment").map(|(_, value)| value.into_owned());
        assert_eq!(environment.as_deref(), Some("env-headless"));
        let with_qr = report.render_with(RenderOptions { qr: true });
        let text_only = report.render_with(RenderOptions { qr: false });
        for output in [&with_qr, &text_only] {
            assert!(output.contains("Pairing code: 246810"));
            assert!(output.contains("Host identity: env-headless"));
            assert!(output.contains(&report.addresses[0].invitation));
        }
        assert!(with_qr.contains("Scan with the Koko mobile app") && with_qr.contains('█'));
        assert!(!text_only.contains("Scan with") && !text_only.contains('█') && !text_only.contains('▀'));
        assert!(text_only.contains("Open the invitation below on another device."));
        assert_eq!(report.render(), with_qr, "callers that do not choose keep the QR");
        let json = serde_json::to_value(&report).unwrap();
        assert_eq!(json["pairing_id"], "9a1f2b3c-0000-4000-8000-000000000001");
        assert_eq!(json["environment_id"], "env-headless");
    }
}

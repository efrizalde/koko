//! `previews.probe`: one bounded GET against a loopback or private-network
//! address, used before the Preview panel loads a dev server and by port
//! discovery. Public hosts are refused outright (no SSRF surface), redirects
//! are never followed, and at most 64 KB of the body is read.

use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

use koko_protocol::methods::{PreviewFrameBlock, PreviewProbeError, PreviewProbeResult};

/// Total budget for one probe (spec 5.1).
pub const PROBE_TIMEOUT: Duration = Duration::from_millis(1500);
/// Body bytes read for `<title>` and `<link rel=icon>`.
pub const MAX_BODY: usize = 64 * 1024;
/// Largest favicon embedded as a data URL.
pub const MAX_FAVICON: usize = 16 * 1024;

/// The address is not loopback or private-network.
#[derive(Debug, thiserror::Error)]
#[error("invalid_address: preview probes only reach this computer or its private network")]
pub struct InvalidAddress;

/// Everything a probe learned; `result` is what `previews.probe` returns.
#[derive(Debug, Clone)]
pub struct ProbeOutcome {
    pub result: PreviewProbeResult,
    pub content_type: Option<String>,
    pub server: Option<String>,
    pub powered_by: Option<String>,
    /// `href` of the first `<link rel=icon>`, unresolved.
    pub favicon_href: Option<String>,
    /// Every `<link rel=icon>` in the page, unresolved (reply link icons pick a light and a dark one).
    pub icons: Vec<crate::link_icon::IconLink>,
    /// Whether the body mentions Vite's client.
    pub vite: bool,
    pub resolved: Option<SocketAddr>,
}

fn blank() -> PreviewProbeResult {
    PreviewProbeResult { reachable: false, status: None, error: None, blocked_by: None, title: None, favicon: None, location: None }
}

impl ProbeOutcome {
    pub fn is_html(&self) -> bool {
        self.content_type.as_deref().is_some_and(|value| value.to_ascii_lowercase().contains("text/html"))
    }

    pub fn is_redirect(&self) -> bool {
        self.result.location.is_some() && self.result.status.is_some_and(|status| (300..400).contains(&status))
    }
}

/// Loopback, private (RFC 1918), CGNAT (Tailscale), link-local and unique-local
/// addresses. `0.0.0.0` / `::` reach the local machine and are allowed.
pub fn is_local_or_private_ip(ip: IpAddr) -> bool {
    // Cloud instance metadata (AWS, GCP, Azure, AWS's IPv6 form, and
    // Alibaba's, which sits inside the CGNAT range allowed below) is never a
    // dev server, and a remote daemon on a VM must not reach it by DNS name.
    const METADATA: [IpAddr; 3] = [
        IpAddr::V4(std::net::Ipv4Addr::new(169, 254, 169, 254)),
        IpAddr::V4(std::net::Ipv4Addr::new(100, 100, 100, 200)),
        IpAddr::V6(std::net::Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254)),
    ];
    if METADATA.contains(&ip) {
        return false;
    }
    match ip {
        IpAddr::V4(ip) => {
            let o = ip.octets();
            ip.is_loopback() || ip.is_private() || ip.is_link_local() || ip.is_unspecified() || (o[0] == 100 && (64..128).contains(&o[1]))
        }
        IpAddr::V6(ip) => {
            if let Some(v4) = ip.to_ipv4_mapped() {
                return is_local_or_private_ip(IpAddr::V4(v4));
            }
            let first = ip.segments()[0];
            ip.is_loopback() || ip.is_unspecified() || (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80
        }
    }
}

/// Probe `raw_url` with the default 1.5 s budget. A reachable page also
/// carries its site icon, fetched here from the same host so the chrome
/// never loads a page-supplied image address itself.
pub async fn probe(raw_url: &str) -> Result<PreviewProbeResult, InvalidAddress> {
    let outcome = probe_detailed(raw_url, PROBE_TIMEOUT).await?;
    let wants_icon = outcome.result.reachable && (outcome.is_html() || outcome.is_redirect());
    let mut result = outcome.result;
    if wants_icon && let Some(addr) = outcome.resolved {
        result.favicon = favicon_data_url(raw_url.trim(), outcome.favicon_href.as_deref(), addr, PROBE_TIMEOUT).await;
    }
    Ok(result)
}

/// Probe with a caller-chosen budget, keeping headers and body hints.
pub async fn probe_detailed(raw_url: &str, timeout: Duration) -> Result<ProbeOutcome, InvalidAddress> {
    let url = reqwest::Url::parse(raw_url.trim()).map_err(|_| InvalidAddress)?;
    if !matches!(url.scheme(), "http" | "https") || !url.username().is_empty() || url.password().is_some() {
        return Err(InvalidAddress);
    }
    let host = url.host_str().ok_or(InvalidAddress)?.to_string();
    // The shared classifier is strict: IP literals, `localhost`, `*.localhost`, `*.local`.
    if !super::is_local_or_private_host(&host) {
        return Err(InvalidAddress);
    }
    let port = url.port_or_known_default().ok_or(InvalidAddress)?;
    let literal: Option<IpAddr> = host.trim_start_matches('[').trim_end_matches(']').parse().ok();
    let deadline = tokio::time::Instant::now() + timeout;

    let (addr, all) = match literal {
        Some(ip) => {
            if !is_local_or_private_ip(ip) {
                return Err(InvalidAddress);
            }
            (SocketAddr::new(ip, port), vec![SocketAddr::new(ip, port)])
        }
        None => {
            let resolved = match tokio::time::timeout_at(deadline, tokio::net::lookup_host((host.as_str(), port))).await {
                Err(_) => return Ok(failed(PreviewProbeError::TimedOut)),
                Ok(Err(_)) => return Ok(failed(PreviewProbeError::Dns)),
                Ok(Ok(addrs)) => addrs.collect::<Vec<_>>(),
            };
            if resolved.is_empty() {
                return Ok(failed(PreviewProbeError::Dns));
            }
            // Every answer must be local: a name that also resolves to a public address is refused.
            if !resolved.iter().all(|addr| is_local_or_private_ip(addr.ip())) {
                return Err(InvalidAddress);
            }
            (resolved[0], resolved)
        }
    };

    let mut outcome = match tokio::time::timeout_at(deadline, fetch(url, &host, &all, literal.is_none(), timeout)).await {
        Ok(outcome) => outcome,
        Err(_) => failed(PreviewProbeError::TimedOut),
    };
    outcome.resolved = Some(addr);
    Ok(outcome)
}

fn failed(error: PreviewProbeError) -> ProbeOutcome {
    ProbeOutcome {
        result: PreviewProbeResult { error: Some(error), ..blank() },
        content_type: None,
        server: None,
        powered_by: None,
        favicon_href: None,
        icons: Vec::new(),
        vite: false,
        resolved: None,
    }
}

fn client(host: &str, addrs: &[SocketAddr], pin: bool, timeout: Duration) -> Option<reqwest::Client> {
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(timeout)
        .user_agent("Koko-Preview-Probe")
        .pool_max_idle_per_host(0);
    if pin {
        builder = builder.resolve_to_addrs(host, addrs);
    }
    builder.build().ok()
}

async fn fetch(url: reqwest::Url, host: &str, addrs: &[SocketAddr], pin: bool, timeout: Duration) -> ProbeOutcome {
    let Some(client) = client(host, addrs, pin, timeout) else { return failed(PreviewProbeError::NotHttp) };
    let response = match client.get(url).header(reqwest::header::ACCEPT, "text/html").send().await {
        Ok(response) => response,
        Err(error) => return failed(classify(&error)),
    };
    let status = response.status().as_u16();
    let headers = response.headers().clone();
    let text = |name: reqwest::header::HeaderName| headers.get(name).and_then(|value| value.to_str().ok()).map(str::to_string);
    let content_type = text(reqwest::header::CONTENT_TYPE);
    let is_html = content_type.as_deref().is_some_and(|value| value.to_ascii_lowercase().contains("text/html"));
    let location = text(reqwest::header::LOCATION);

    let mut body = Vec::new();
    let mut response = response;
    if is_html {
        while body.len() < MAX_BODY {
            match response.chunk().await {
                Ok(Some(chunk)) => body.extend_from_slice(&chunk),
                _ => break,
            }
        }
        body.truncate(MAX_BODY);
    }
    let body_text = String::from_utf8_lossy(&body);

    let mut result = PreviewProbeResult { reachable: true, status: Some(status), location, ..blank() };
    if status >= 500 && !is_html {
        result.reachable = false;
        result.error = Some(PreviewProbeError::HttpStatus);
    }
    result.blocked_by = frame_block(&headers);
    let mut favicon_href = None;
    let mut icons = Vec::new();
    let mut vite = false;
    if is_html {
        result.title = html_title(&body_text);
        favicon_href = html_icon_href(&body_text);
        icons = crate::link_icon::icon_links(&body_text);
        vite = body_text.contains("/@vite/client");
    }
    ProbeOutcome {
        result,
        content_type,
        server: text(reqwest::header::SERVER),
        powered_by: text(reqwest::header::HeaderName::from_static("x-powered-by")),
        favicon_href,
        icons,
        vite,
        resolved: addrs.first().copied(),
    }
}

fn classify(error: &reqwest::Error) -> PreviewProbeError {
    if error.is_timeout() {
        return PreviewProbeError::TimedOut;
    }
    let mut chain = String::new();
    let mut refused = false;
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(error);
    while let Some(current) = source {
        if let Some(io) = current.downcast_ref::<std::io::Error>() {
            refused |= io.kind() == std::io::ErrorKind::ConnectionRefused;
            if io.kind() == std::io::ErrorKind::TimedOut {
                return PreviewProbeError::TimedOut;
            }
        }
        chain.push_str(&current.to_string().to_ascii_lowercase());
        chain.push(' ');
        source = current.source();
    }
    if refused || chain.contains("connection refused") {
        PreviewProbeError::ConnectionRefused
    } else if chain.contains("certificate") || chain.contains("tls") || chain.contains("ssl") || chain.contains("handshake") {
        PreviewProbeError::Tls
    } else if chain.contains("dns error") || chain.contains("failed to lookup") {
        PreviewProbeError::Dns
    } else if error.is_connect() && !chain.contains("invalid http") {
        PreviewProbeError::ConnectionRefused
    } else {
        PreviewProbeError::NotHttp
    }
}

/// `X-Frame-Options: DENY|SAMEORIGIN` or a CSP whose `frame-ancestors` lacks `*`.
pub fn frame_block(headers: &reqwest::header::HeaderMap) -> Option<PreviewFrameBlock> {
    for value in headers.get_all("x-frame-options") {
        let value = value.to_str().unwrap_or_default().trim();
        let upper = value.to_ascii_uppercase();
        if upper.starts_with("DENY") || upper.starts_with("SAMEORIGIN") || upper.starts_with("ALLOW-FROM") {
            return Some(PreviewFrameBlock { header: "x-frame-options".into(), value: value.to_string() });
        }
    }
    for value in headers.get_all("content-security-policy") {
        let value = value.to_str().unwrap_or_default();
        if let Some(directive) = frame_ancestors(value)
            && !directive.split_ascii_whitespace().skip(1).any(|source| source == "*")
        {
            return Some(PreviewFrameBlock { header: "content-security-policy".into(), value: directive.to_string() });
        }
    }
    None
}

/// The `frame-ancestors ...` directive of one CSP header value, if any.
pub fn frame_ancestors(csp: &str) -> Option<&str> {
    csp.split(';')
        .map(str::trim)
        .find(|directive| directive.split_ascii_whitespace().next().is_some_and(|name| name.eq_ignore_ascii_case("frame-ancestors")))
}

/// A small HTML tag scanner: comments and quoted attributes cannot introduce tags.
/// Raw-text/RCDATA elements are skipped by `html_title`, just as the browser tokenizer does.
fn html_tag<'a>(html: &'a str, lower: &'a str, mut from: usize) -> Option<(usize, usize, &'a str, bool)> {
    let bytes = lower.as_bytes();
    while let Some(found) = lower[from..].find('<') {
        let start = from + found;
        if lower[start..].starts_with("<!--") {
            let rest = &lower[start + 4..];
            let close = [rest.find("-->").map(|i| i + 3), rest.find("--!>").map(|i| i + 4)].into_iter().flatten().min()?;
            from = start + 4 + close;
            continue;
        }
        let closing = bytes.get(start + 1) == Some(&b'/');
        let name_start = start + if closing { 2 } else { 1 };
        let mut name_end = name_start;
        while bytes.get(name_end).is_some_and(u8::is_ascii_alphanumeric) {
            name_end += 1;
        }
        if name_end == name_start || !bytes.get(name_end).is_some_and(|b| b.is_ascii_whitespace() || matches!(b, b'/' | b'>')) {
            // Declarations are consumed as a whole; text `<` is not a tag opener.
            if matches!(bytes.get(start + 1), Some(b'!' | b'?')) {
                from = start + lower[start..].find('>')? + 1;
            } else {
                from = start + 1;
            }
            continue;
        }
        let mut quote = None;
        for (offset, byte) in html.as_bytes()[name_end..].iter().copied().enumerate() {
            if let Some(q) = quote {
                if byte == q {
                    quote = None;
                }
            } else if matches!(byte, b'\'' | b'"') {
                quote = Some(byte);
            } else if byte == b'>' {
                return Some((start, name_end + offset + 1, &lower[name_start..name_end], closing));
            }
        }
        return None;
    }
    None
}

fn html_title(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let mut from = 0;
    let mut inert = Vec::new();
    while let Some((_, end, name, closing)) = html_tag(html, &lower, from) {
        from = end;
        if closing {
            if inert.last().is_some_and(|last| *last == name) {
                inert.pop();
            }
            continue;
        }
        if matches!(name, "template" | "svg" | "math") {
            inert.push(name);
        }
        if name == "plaintext" {
            return None;
        }
        if matches!(name, "title" | "script" | "style" | "textarea" | "xmp" | "iframe" | "noembed" | "noframes") {
            // Inside these elements `<title>` is text, even inside JavaScript strings.
            let needle = format!("</{name}");
            let mut search = end;
            let close = loop {
                let start = search + lower[search..].find(&needle)?;
                let boundary = start + needle.len();
                if lower.as_bytes().get(boundary).is_some_and(|b| b.is_ascii_whitespace() || matches!(b, b'/' | b'>')) {
                    break start;
                }
                search = boundary;
            };
            if name == "title" && inert.is_empty() {
                let decoded = decode_entities(&html[end..close]);
                let title = decoded.split_whitespace().collect::<Vec<_>>().join(" ");
                return (!title.is_empty()).then(|| title.chars().take(200).collect());
            }
            from = close;
        }
    }
    None
}

fn decode_entities(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find('&') {
        out.push_str(&rest[..start]);
        rest = &rest[start..];
        let decoded = rest.find(';').filter(|end| *end <= 12).and_then(|end| {
            let entity = &rest[1..end];
            let value = match entity {
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" | "#39" => Some('\''),
                "amp" => Some('&'),
                "nbsp" => Some(' '),
                _ => entity
                    .strip_prefix("#x")
                    .or_else(|| entity.strip_prefix("#X"))
                    .and_then(|hex| u32::from_str_radix(hex, 16).ok())
                    .or_else(|| entity.strip_prefix('#').and_then(|number| number.parse().ok()))
                    .and_then(char::from_u32),
            }?;
            Some((end, value))
        });
        if let Some((end, value)) = decoded {
            out.push(value);
            rest = &rest[end + 1..];
        } else {
            out.push('&');
            rest = &rest[1..];
        }
    }
    out.push_str(rest);
    out
}

fn html_icon_href(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let mut from = 0;
    while let Some(found) = lower[from..].find("<link") {
        let start = from + found;
        let end = start + lower[start..].find('>')?;
        let tag = &html[start..end];
        let rel = attr(tag, "rel").unwrap_or_default().to_ascii_lowercase();
        if rel.split_ascii_whitespace().any(|word| word == "icon")
            && let Some(href) = attr(tag, "href")
            && !href.is_empty()
        {
            return Some(href);
        }
        from = end;
    }
    None
}

pub(crate) fn attr(tag: &str, name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let mut from = 0;
    while let Some(found) = lower[from..].find(name) {
        let start = from + found;
        from = start + name.len();
        let before_ok = start == 0 || lower.as_bytes()[start - 1].is_ascii_whitespace();
        let rest = tag[from..].trim_start();
        let Some(rest) = rest.strip_prefix('=') else { continue };
        if !before_ok {
            continue;
        }
        let rest = rest.trim_start();
        return Some(match rest.chars().next()? {
            quote @ ('"' | '\'') => rest[1..].split(quote).next()?.to_string(),
            _ => rest.split(|c: char| c.is_ascii_whitespace() || c == '>').next()?.to_string(),
        });
    }
    None
}

/// Fetch a same-host favicon (<= 16 KB image) as a data URL.
pub async fn favicon_data_url(page_url: &str, href: Option<&str>, addr: SocketAddr, timeout: Duration) -> Option<String> {
    use base64::Engine as _;
    let (kind, bytes) = icon_bytes(page_url, href, addr, timeout, MAX_FAVICON).await?;
    Some(format!("data:{kind};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}

/// A same-host image of at most `max` bytes (`/favicon.ico` without `href`) and its content type.
async fn icon_bytes(page_url: &str, href: Option<&str>, addr: SocketAddr, timeout: Duration, max: usize) -> Option<(String, Vec<u8>)> {
    let page = reqwest::Url::parse(page_url).ok()?;
    let target = match href {
        Some(href) => page.join(href).ok()?,
        None => page.join("/favicon.ico").ok()?,
    };
    if target.host_str() != page.host_str() || target.port_or_known_default() != page.port_or_known_default() {
        return None;
    }
    let host = page.host_str()?;
    let client = client(host, &[addr], host.parse::<IpAddr>().is_err(), timeout)?;
    let fetch = async {
        let mut response = client.get(target).send().await.ok()?;
        if !response.status().is_success() {
            return None;
        }
        let kind = response.headers().get(reqwest::header::CONTENT_TYPE)?.to_str().ok()?.split(';').next()?.trim().to_ascii_lowercase();
        if !kind.starts_with("image/") {
            return None;
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            bytes.extend_from_slice(&chunk);
            if bytes.len() > max {
                return None;
            }
        }
        (!bytes.is_empty()).then_some((kind, bytes))
    };
    tokio::time::timeout(timeout, fetch).await.ok().flatten()
}

/// A public site's own icon, for the default look and, when the site publishes one, for dark mode, each measured for
/// readability (`crate::link_icon`). DNS is pinned for every request and redirects stay closed.
pub async fn public_favicons(raw: &str) -> Option<crate::link_icon::SiteIcons> {
    let mut url = reqwest::Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "http" | "https") || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    url.set_path("/");
    url.set_query(None);
    url.set_fragment(None);
    let host = url.host_str()?.to_string();
    let port = url.port_or_known_default()?;
    let work = async {
        let addrs: Vec<_> = tokio::net::lookup_host((host.as_str(), port)).await.ok()?.collect();
        if addrs.is_empty()
            || addrs.iter().any(|addr| is_local_or_private_ip(addr.ip()) || addr.ip().is_unspecified() || addr.ip().is_multicast())
        {
            return None;
        }
        site_icons(&url, &host, &addrs).await
    };
    tokio::time::timeout(Duration::from_secs(4), work).await.ok().flatten()
}

/// The page's icons from already-vetted addresses: the best light candidate that decodes (then `/favicon.ico`), and a
/// dark one from a `prefers-color-scheme: dark` link or from the chosen SVG's own dark styles.
async fn site_icons(url: &reqwest::Url, host: &str, addrs: &[SocketAddr]) -> Option<crate::link_icon::SiteIcons> {
    use crate::link_icon;
    let timeout = Duration::from_secs(3);
    let page = fetch(url.clone(), host, addrs, true, timeout).await;
    let (light, dark) = link_icon::candidates(&page.icons);
    let load = |href: Option<String>| async move {
        let (_, bytes) = icon_bytes(url.as_str(), href.as_deref(), addrs[0], timeout, link_icon::MAX_BYTES).await?;
        tokio::task::spawn_blocking(move || {
            if link_icon::is_svg(&bytes) {
                let (light, dark) = link_icon::svg_variants(std::str::from_utf8(&bytes).ok()?);
                let light = link_icon::decode(light.as_bytes())?;
                Some((light, dark.and_then(|dark| link_icon::decode(dark.as_bytes()))))
            } else {
                Some((link_icon::decode(&bytes)?, None))
            }
        })
        .await
        .ok()
        .flatten()
    };
    let hrefs = light.iter().take(3).map(|link| Some(link.href.clone())).chain([None]);
    let mut chosen = None;
    for href in hrefs {
        if let Some(found) = load(href).await {
            chosen = Some(found);
            break;
        }
    }
    let (light, adaptive) = chosen?;
    let mut dark_icon = None;
    for link in dark.iter().take(2) {
        if let Some((icon, _)) = load(Some(link.href.clone())).await {
            dark_icon = Some(icon);
            break;
        }
    }
    Some(link_icon::SiteIcons { light, dark: dark_icon.or(adaptive) })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// One-shot-per-connection server answering every request with `response`.
    pub(crate) async fn serve(response: &'static str) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else { return };
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let _ = socket.read(&mut buf).await;
                    let _ = socket.write_all(response.as_bytes()).await;
                    let _ = socket.shutdown().await;
                });
            }
        });
        port
    }

    const HTML: &str = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\n\r\n<html><head><title> Hello &amp; welcome </title><link rel=\"shortcut icon\" href=\"/f.png\"></head><body>x</body></html>";

    #[tokio::test]
    async fn html_server_reports_title() {
        let port = serve(HTML).await;
        let result = probe(&format!("http://127.0.0.1:{port}/")).await.unwrap();
        assert!(result.reachable);
        assert_eq!(result.status, Some(200));
        assert_eq!(result.title.as_deref(), Some("Hello & welcome"));
        assert!(result.error.is_none() && result.blocked_by.is_none());
    }

    #[tokio::test]
    async fn probe_carries_the_same_host_favicon_only() {
        let html = r#"<html><head><title>App</title><link rel="icon" href="/f.png"></head></html>"#;
        let addr = serve_site(vec![("/", "text/html", html.into()), ("/f.png", "image/png", png_mark([200, 30, 30]))]).await;
        let result = probe(&format!("http://{addr}/")).await.unwrap();
        assert!(
            result.favicon.as_deref().is_some_and(|icon| icon.starts_with("data:image/png;base64,")),
            "the chrome gets the page icon without fetching it"
        );

        let html = r#"<html><head><link rel="icon" href="https://example.com/i.png"></head></html>"#;
        let addr = serve_site(vec![("/", "text/html", html.into())]).await;
        let result = probe(&format!("http://{addr}/")).await.unwrap();
        assert!(result.favicon.is_none(), "an icon on another host is never fetched");
    }

    #[tokio::test]
    async fn localhost_name_resolves_locally() {
        let port = serve(HTML).await;
        let result = probe(&format!("http://localhost:{port}/")).await.unwrap();
        assert!(result.reachable);
    }

    #[tokio::test]
    async fn x_frame_options_is_reported() {
        let port =
            serve("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nX-Frame-Options: SAMEORIGIN\r\nConnection: close\r\n\r\n<title>t</title>")
                .await;
        let result = probe(&format!("http://127.0.0.1:{port}")).await.unwrap();
        let block = result.blocked_by.unwrap();
        assert_eq!((block.header.as_str(), block.value.as_str()), ("x-frame-options", "SAMEORIGIN"));
    }

    #[tokio::test]
    async fn csp_frame_ancestors_is_reported_unless_wildcard() {
        let port = serve("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Security-Policy: default-src 'self'; frame-ancestors 'self'\r\nConnection: close\r\n\r\nx").await;
        let result = probe(&format!("http://127.0.0.1:{port}")).await.unwrap();
        let block = result.blocked_by.unwrap();
        assert_eq!(block.header, "content-security-policy");
        assert_eq!(block.value, "frame-ancestors 'self'");

        let open =
            serve("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Security-Policy: frame-ancestors *\r\nConnection: close\r\n\r\nx")
                .await;
        assert!(probe(&format!("http://127.0.0.1:{open}")).await.unwrap().blocked_by.is_none());
    }

    #[tokio::test]
    async fn redirects_are_reported_not_followed() {
        let port = serve("HTTP/1.1 302 Found\r\nLocation: /login\r\nConnection: close\r\n\r\n").await;
        let result = probe(&format!("http://127.0.0.1:{port}")).await.unwrap();
        assert_eq!(result.status, Some(302));
        assert_eq!(result.location.as_deref(), Some("/login"));
        assert!(result.reachable);
    }

    #[tokio::test]
    async fn non_http_listener_is_not_http() {
        let port = serve("SSH-2.0-OpenSSH_9.0\r\n").await;
        let result = probe(&format!("http://127.0.0.1:{port}")).await.unwrap();
        assert!(!result.reachable);
        assert_eq!(result.error, Some(PreviewProbeError::NotHttp));
    }

    #[tokio::test]
    async fn server_error_without_html_is_http_status() {
        let port = serve("HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nno").await;
        let result = probe(&format!("http://127.0.0.1:{port}")).await.unwrap();
        assert_eq!((result.reachable, result.status, result.error), (false, Some(503), Some(PreviewProbeError::HttpStatus)));
    }

    #[tokio::test]
    async fn closed_port_is_connection_refused() {
        // Port zero can never be a listening TCP endpoint: binding it allocates
        // another port. This cannot race another test taking a just-freed port.
        let result = probe("http://127.0.0.1:0").await.unwrap();
        assert!(!result.reachable);
        assert_eq!(result.error, Some(PreviewProbeError::ConnectionRefused));
    }

    #[tokio::test]
    async fn silent_server_times_out() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _held = listener.accept().await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        });
        let outcome = probe_detailed(&format!("http://127.0.0.1:{port}"), Duration::from_millis(300)).await.unwrap();
        assert_eq!(outcome.result.error, Some(PreviewProbeError::TimedOut));
    }

    #[tokio::test]
    async fn public_hosts_are_refused() {
        for url in [
            "http://example.com",
            "http://8.8.8.8/",
            "https://1.1.1.1",
            "http://[2001:4860:4860::8888]/",
            "ftp://127.0.0.1",
            "http://user:pw@127.0.0.1/",
            "not a url",
        ] {
            assert!(probe(url).await.is_err(), "{url} must be refused");
        }
    }

    #[test]
    fn local_and_private_classification() {
        for ok in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.5",
            "100.100.1.1",
            "169.254.1.1",
            "::1",
            "fd00::1",
            "fe80::1",
            "::ffff:127.0.0.1",
            "0.0.0.0",
        ] {
            assert!(is_local_or_private_ip(ok.parse().unwrap()), "{ok}");
        }
        for no in [
            "8.8.8.8",
            "172.32.0.1",
            "100.128.0.1",
            "2001:4860:4860::8888",
            "::ffff:8.8.8.8",
            "169.254.169.254",
            "::ffff:169.254.169.254",
            "100.100.100.200",
            "::ffff:100.100.100.200",
            "fd00:ec2::254",
        ] {
            assert!(!is_local_or_private_ip(no.parse().unwrap()), "{no}");
        }
    }

    #[test]
    fn title_ignores_comment_script_and_attribute_decoys() {
        let html = r#"<!doctype html><!-- do not parse <title> tags. --> <title data-sm>OpenCode</title>"#;
        assert_eq!(html_title(html).as_deref(), Some("OpenCode"));
        let html = r#"<script>const s = '<title>wrong</title>'; const t = '</scriptx>';</script>
            <style>/* <title>wrong</title> */</style><meta data-note="<title>wrong</title>">
            <template><title>wrong</title></template><svg><title>wrong</title></svg>
            <TITLE data-label='>'> A &amp; B &#x1f680; &#169; &nbsp; C </TITLE>"#;
        assert_eq!(html_title(html).as_deref(), Some("A & B 🚀 © C"));
        assert_eq!(html_title("<!-- <title>decoy</title>"), None);
        assert_eq!(html_title("<script>const s = '<title>decoy</title>'"), None);
        assert_eq!(html_title("<textarea><title>decoy</title></textarea><title>Real</title>").as_deref(), Some("Real"));
        assert_eq!(html_title("<title>cut off"), None);
    }

    #[test]
    fn html_scanning() {
        assert_eq!(html_title("<TITLE lang=x>A\n b</TITLE>").as_deref(), Some("A b"));
        assert_eq!(html_title("<titlefoo>x</titlefoo>"), None);
        assert_eq!(html_icon_href("<link rel=stylesheet href=a.css><link href='/i.svg' rel='icon'>").as_deref(), Some("/i.svg"));
        assert_eq!(html_icon_href("<link rel=\"apple-touch-icon\" href=a>"), None);
    }

    /// A server answering each path with its own body; anything else is a 404.
    async fn serve_site(routes: Vec<(&'static str, &'static str, Vec<u8>)>) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let routes = std::sync::Arc::new(routes);
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else { return };
                let routes = routes.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let request = String::from_utf8_lossy(&buf[..n]).to_string();
                    let path = request.split_whitespace().nth(1).unwrap_or("/").to_string();
                    let response = match routes.iter().find(|(route, _, _)| *route == path) {
                        Some((_, kind, body)) => {
                            let mut out = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                body.len()
                            )
                            .into_bytes();
                            out.extend_from_slice(body);
                            out
                        }
                        None => b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
                    };
                    let _ = socket.write_all(&response).await;
                    let _ = socket.shutdown().await;
                });
            }
        });
        addr
    }

    fn png_mark(rgb: [u8; 3]) -> Vec<u8> {
        let image = image::RgbaImage::from_fn(32, 32, |x, y| {
            image::Rgba([rgb[0], rgb[1], rgb[2], if (8..24).contains(&x) && (8..24).contains(&y) { 255 } else { 0 }])
        });
        let mut out = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(image).write_to(&mut out, image::ImageFormat::Png).unwrap();
        out.into_inner()
    }

    const ADAPTIVE_SVG: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><style>path{fill:#111}@media (prefers-color-scheme: dark){path{fill:#eee}}</style><path d="M8 8h16v16H8z"/></svg>"#;

    async fn icons_of(addr: SocketAddr) -> crate::link_icon::SiteIcons {
        let url = reqwest::Url::parse(&format!("http://{addr}/")).unwrap();
        site_icons(&url, "127.0.0.1", &[addr]).await.expect("icons")
    }

    #[tokio::test]
    async fn site_icons_take_the_dark_mode_link_or_the_svgs_own_dark_styles() {
        use crate::link_icon::Ink;
        let html = r#"<html><head><link rel="icon" href="/icon.svg" type="image/svg+xml"><link rel="icon" href="/dark.png" media="(prefers-color-scheme: dark)"></head></html>"#;
        let addr = serve_site(vec![
            ("/", "text/html", html.into()),
            ("/icon.svg", "image/svg+xml", ADAPTIVE_SVG.into()),
            ("/dark.png", "image/png", png_mark([250, 250, 250])),
        ])
        .await;
        let icons = icons_of(addr).await;
        assert_eq!(icons.light.tone.ink, Ink::Dark);
        assert!(icons.dark.as_ref().unwrap().tone.luminance > 0.95, "the published dark link (an opaque white mark) wins");

        let html = r#"<link rel="icon" href="/icon.svg">"#;
        let addr = serve_site(vec![("/", "text/html", html.into()), ("/icon.svg", "image/svg+xml", ADAPTIVE_SVG.into())]).await;
        let icons = icons_of(addr).await;
        assert_eq!(icons.light.tone.ink, Ink::Dark);
        let dark = icons.dark.unwrap();
        assert_eq!(dark.tone.ink, Ink::Light, "the SVG's own dark styles");
        assert!(dark.tone.luminance > 0.8);
    }

    #[tokio::test]
    async fn site_icons_fall_back_to_favicon_ico_and_measure_it() {
        use crate::link_icon::Ink;
        // A broken first choice is skipped; a page without icon links uses /favicon.ico.
        let html = r#"<link rel="icon" href="/missing.svg">"#;
        let addr = serve_site(vec![("/", "text/html", html.into()), ("/favicon.ico", "image/x-icon", png_mark([0, 0, 0]))]).await;
        let icons = icons_of(addr).await;
        assert_eq!((icons.light.tone.ink, icons.light.tone.luminance), (Ink::Dark, 0.0));
        assert!(icons.dark.is_none());
        let value = icons.to_json();
        assert_eq!(value["faviconInk"], "dark");
        assert!(value.get("faviconDark").is_none());
    }
}

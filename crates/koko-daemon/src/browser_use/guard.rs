//! The network guard: every request of a chat's browser leaves through a small forward proxy in
//! this process, which looks at the address actually being connected to.
//!
//! The browser gets the proxy when its private context is made and has no other way out (no direct
//! DNS, no UDP). The proxy resolves a name itself, refuses it when any answer is refused, and
//! connects to an address it checked, so a name cannot answer differently the second time. Which
//! *sites* a chat may open is decided one level up, on documents (`engine.rs`); this level keeps
//! pages away from cloud metadata, this computer's own services and the local network.

use std::collections::{HashSet, VecDeque};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail, ensure};
use base64::Engine as _;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Semaphore;
use tokio::task::{JoinHandle, JoinSet};
use url::{Host, Url};

/// Connections one chat's pages may hold at once.
const MAX_CONNECTIONS: usize = 256;
const MAX_HEAD: usize = 64 * 1024;
const HEAD_TIMEOUT: Duration = Duration::from_secs(15);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_REFUSALS: usize = 32;

/// Where an address leads.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub(super) enum Place {
    /// This computer: a dev server.
    #[default]
    Local,
    /// Another device on the local network.
    Private,
    Public,
    /// Never reached: metadata services, link-local, multicast and reserved ranges.
    Never,
}

impl Place {
    /// Whether a page from here would reach further in by asking for something there: the open internet for the local
    /// network or this computer, a device on the network for this computer.
    pub(super) fn is_outside_of(self, there: Place) -> bool {
        match self {
            Self::Local => false,
            Self::Private => matches!(there, Self::Local | Self::Never),
            Self::Public | Self::Never => there != Self::Public,
        }
    }
}

pub(super) fn place_of_ip(ip: IpAddr) -> Place {
    match ip {
        IpAddr::V4(ip) => place_of_v4(ip),
        IpAddr::V6(ip) => place_of_v6(ip),
    }
}

fn place_of_v4(ip: Ipv4Addr) -> Place {
    let o = ip.octets();
    if ip.is_loopback() || ip.is_unspecified() {
        Place::Local
    } else if o == [100, 100, 100, 200]
        || o == [168, 63, 129, 16]
        || o[0] == 0
        || ip.is_link_local()
        || o[0] >= 224
        || o[..3] == [192, 0, 0]
    {
        // Alibaba's and Azure's metadata addresses sit in ranges that are otherwise ordinary; AWS, Google and
        // Azure answer on link-local 169.254.169.254.
        Place::Never
    } else if ip.is_private() || (o[0] == 100 && (64..=127).contains(&o[1])) {
        Place::Private
    } else {
        Place::Public
    }
}

fn place_of_v6(ip: Ipv6Addr) -> Place {
    let s = ip.segments();
    if ip.is_loopback() || ip.is_unspecified() {
        return Place::Local;
    }
    // An IPv4 address in IPv6 clothes (mapped, compatible, NAT64, 6to4) is judged as that address.
    let embedded = match s {
        [0, 0, 0, 0, 0, 0xffff | 0, a, b] | [0x64, 0xff9b, 0, 0, 0, 0, a, b] | [0x2002, a, b, ..] => {
            Some(Ipv4Addr::new((a >> 8) as u8, a as u8, (b >> 8) as u8, b as u8))
        }
        _ => None,
    };
    if let Some(v4) = embedded {
        return place_of_v4(v4);
    }
    if s == [0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254] || s[0] & 0xffc0 == 0xfe80 || s[0] & 0xff00 == 0xff00 {
        Place::Never
    } else if s[0] & 0xfe00 == 0xfc00 {
        Place::Private
    } else {
        Place::Public
    }
}

/// Where a host leads by its spelling alone. Names other than these are public until resolved.
pub(super) fn place_of_host(host: &str) -> Place {
    match Host::parse(host) {
        Ok(Host::Ipv4(ip)) => place_of_v4(ip),
        Ok(Host::Ipv6(ip)) => place_of_v6(ip),
        Ok(Host::Domain(name)) => {
            let name = name.trim_end_matches('.').to_ascii_lowercase();
            if name == "localhost" || name.ends_with(".localhost") {
                Place::Local
            } else if matches!(
                name.as_str(),
                "metadata" | "metadata.google.internal" | "metadata.goog" | "instance-data" | "instance-data.ec2.internal"
            ) {
                Place::Never
            } else if name.ends_with(".local") || name.ends_with(".internal") {
                Place::Private
            } else {
                Place::Public
            }
        }
        Err(_) => Place::Never,
    }
}

/// `host` without the dressing that does not make it another site.
pub(super) fn site_name(host: &str) -> String {
    let host = host.trim_matches(['[', ']']).trim_end_matches('.').to_ascii_lowercase();
    host.strip_prefix("www.").map(str::to_owned).unwrap_or(host)
}

/// Whether a saved entry (`example.com`, `*.example.com`) names this site. A block covers the
/// site's subdomains too; an allowance is only as wide as it was written.
pub(super) fn entry_covers(entry: &str, host: &str, subdomains: bool) -> bool {
    let host = site_name(host);
    let (entry, wide) = match entry.trim().strip_prefix("*.") {
        Some(rest) => (site_name(rest), true),
        None => (site_name(entry.trim()), subdomains),
    };
    !entry.is_empty() && (host == entry || (wide && host.strip_suffix(entry.as_str()).is_some_and(|rest| rest.ends_with('.'))))
}

/// What this chat's connections may reach. Read by the proxy on every request.
#[derive(Default)]
pub(super) struct Reach {
    /// Full access: the local network is open too.
    pub everything: bool,
    pub blocked: Vec<String>,
    /// Hosts on the local network the user allowed, and names that point into it.
    pub inside: HashSet<String>,
    /// Loopback ports no page may reach: Koko itself, the browser's own debugging port, this proxy.
    pub own_ports: HashSet<u16>,
    /// Koko's page server for workspace files: its port, and the only path open on it.
    pub files: Option<(u16, &'static str)>,
    /// A page from outside was opened: what asks for an inside address has to be told apart from now on.
    pub outside: bool,
    /// Where the pages of the tabs come from, one that is about to open included.
    pub open: HashSet<Place>,
    refusals: VecDeque<String>,
}

impl Reach {
    /// Why a request for an inside address may not go on, judged by the page that made it. The browser stops most such
    /// requests by itself (`engine.rs`); sockets and workers only pass here.
    fn intruder(&self, headers: &str, host: &str, there: Place) -> Option<String> {
        let header = |name: &str| {
            headers
                .split("\r\n")
                .find_map(|line| line.split_once(':').filter(|(key, _)| key.eq_ignore_ascii_case(name)))
                .map(|(_, value)| value.trim())
        };
        // A document is the engine's to decide.
        if !self.outside || header("sec-fetch-dest") == Some("document") {
            return None;
        }
        let from = header("origin").filter(|origin| *origin != "null").or_else(|| header("referer"));
        let maker = from.and_then(|from| Url::parse(from).ok()).and_then(|url| url.host_str().map(str::to_owned));
        match maker {
            Some(maker) if !place_of_host(&maker).is_outside_of(there) => None,
            Some(maker) => Some(format!("{maker} asked for {host}, an address on this computer or its network")),
            None if header("sec-fetch-site") == Some("cross-site") => {
                Some(format!("a page that hides its name asked for {host}, an address on this computer or its network"))
            }
            None => None,
        }
    }

    fn refuse(&mut self, reason: String) {
        if self.refusals.back() == Some(&reason) {
            return;
        }
        if self.refusals.len() == MAX_REFUSALS {
            self.refusals.pop_front();
        }
        self.refusals.push_back(reason);
    }

    /// What was refused since the last look, for the agent's report.
    pub(super) fn take_refusals(&mut self) -> Vec<String> {
        self.refusals.drain(..).collect()
    }

    /// Why this host and place may not be reached, or `None`.
    fn objection(&self, host: &str, place: Place, port: u16) -> Option<String> {
        match place {
            Place::Never => Some(format!("{host} leads to a reserved or metadata address, which pages may never reach")),
            Place::Local if self.own_ports.contains(&port) || crate::previews::is_restricted_service_port(port) => {
                Some(format!("port {port} on this computer belongs to a service that is not a web app"))
            }
            Place::Private if crate::previews::is_restricted_service_port(port) => Some(format!("port {port} on {host} is not a web port")),
            Place::Private if !self.everything && !self.inside.contains(&site_name(host)) => {
                Some(format!("{host} is on the local network and was not allowed. Open it with koko_browser_open to ask"))
            }
            Place::Local | Place::Private | Place::Public => None,
        }
    }
}

pub(super) type SharedReach = Arc<Mutex<Reach>>;

fn locked(reach: &SharedReach) -> std::sync::MutexGuard<'_, Reach> {
    reach.lock().unwrap_or_else(|error| error.into_inner())
}

/// The addresses of a host and where they lead together: the least open of them.
pub(super) async fn resolve(host: &str, port: u16) -> Result<(Vec<SocketAddr>, Place)> {
    let spelled = place_of_host(host);
    if spelled == Place::Never {
        return Ok((Vec::new(), Place::Never));
    }
    if spelled == Place::Local {
        // Dev servers listen on one family or the other; try both, whatever the resolver thinks of `*.localhost`.
        return Ok((vec![SocketAddr::from((Ipv4Addr::LOCALHOST, port)), SocketAddr::from((Ipv6Addr::LOCALHOST, port))], Place::Local));
    }
    #[cfg(test)]
    if host.ends_with(".test") || host.ends_with(".test.local") {
        // Made-up public sites, served by the test.
        return Ok((vec![SocketAddr::from((Ipv4Addr::LOCALHOST, port))], Place::Public));
    }
    let bare = host.trim_matches(['[', ']']);
    let found: Vec<SocketAddr> =
        tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::lookup_host((bare, port))).await.context("the name lookup timed out")??.collect();
    ensure!(!found.is_empty(), "the name has no address");
    let mut place = if spelled == Place::Private { Place::Private } else { Place::Public };
    for addr in &found {
        place = match (place, place_of_ip(addr.ip())) {
            (Place::Never, _) | (_, Place::Never) => Place::Never,
            // One public and one inside address is how a name slips in; it counts as inside.
            (Place::Local, _) | (_, Place::Local) => Place::Local,
            (Place::Private, _) | (_, Place::Private) => Place::Private,
            _ => Place::Public,
        };
    }
    Ok((found, place))
}

/// A proxy this computer must use to reach the internet, from the usual variables.
#[derive(Clone)]
struct Upstream {
    addr: String,
    authorization: Option<String>,
    direct: Vec<String>,
}

impl Upstream {
    fn from_env() -> Option<Self> {
        let read =
            |name: &str| std::env::var(name).or_else(|_| std::env::var(name.to_ascii_uppercase())).ok().filter(|v| !v.trim().is_empty());
        Self::parse(
            &read("https_proxy").or_else(|| read("http_proxy")).or_else(|| read("all_proxy"))?,
            &read("no_proxy").unwrap_or_default(),
        )
    }

    fn parse(proxy: &str, direct: &str) -> Option<Self> {
        let proxy = if proxy.contains("://") { proxy.to_owned() } else { format!("http://{proxy}") };
        let url = Url::parse(proxy.trim()).ok().filter(|url| url.scheme() == "http")?;
        let decode = |text: &str| crate::previews::percent_decode(text).unwrap_or_else(|| text.to_owned());
        let authorization = (!url.username().is_empty()).then(|| {
            let pair = format!("{}:{}", decode(url.username()), decode(url.password().unwrap_or_default()));
            format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(pair))
        });
        Some(Self {
            addr: format!("{}:{}", url.host_str()?, url.port_or_known_default()?),
            authorization,
            direct: direct
                .split(',')
                .map(|entry| entry.trim().trim_start_matches('.').to_owned())
                .filter(|entry| !entry.is_empty())
                .collect(),
        })
    }

    fn skips(&self, host: &str) -> bool {
        #[cfg(test)]
        if host.ends_with(".test") || host.ends_with(".test.local") {
            return true;
        }
        self.direct.iter().any(|entry| entry == "*" || entry_covers(entry, host, true))
    }

    fn auth_line(&self) -> String {
        self.authorization.as_ref().map(|value| format!("Proxy-Authorization: {value}\r\n")).unwrap_or_default()
    }
}

/// One chat's proxy. Dropping it closes every connection it carries.
pub(super) struct Guard {
    pub port: u16,
    task: JoinHandle<()>,
}

impl Drop for Guard {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Guard {
    pub(super) async fn start(reach: SharedReach) -> Result<Self> {
        Self::start_with(reach, Upstream::from_env()).await
    }

    async fn start_with(reach: SharedReach, upstream: Option<Upstream>) -> Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let port = listener.local_addr()?.port();
        locked(&reach).own_ports.insert(port);
        let permits = Arc::new(Semaphore::new(MAX_CONNECTIONS));
        let task = tokio::spawn(async move {
            let mut open = JoinSet::new();
            loop {
                let Ok(permit) = permits.clone().acquire_owned().await else { return };
                let stream = tokio::select! {
                    accepted = listener.accept() => match accepted {
                        Ok((stream, _)) => stream,
                        Err(error) => {
                            tracing::debug!(target: "koko::browser", %error, "the guard could not accept a connection");
                            tokio::time::sleep(Duration::from_millis(50)).await;
                            continue;
                        }
                    },
                    Some(_) = open.join_next() => continue,
                };
                let (reach, upstream) = (reach.clone(), upstream.clone());
                open.spawn(async move {
                    let _permit = permit;
                    // A dropped connection is ordinary; the browser says what it meant for the page.
                    let _ = serve(stream, &reach, upstream.as_ref()).await;
                });
            }
        });
        Ok(Self { port, task })
    }
}

/// Read up to and including the blank line that ends a message head. Returns it with what followed.
async fn read_head(stream: &mut TcpStream) -> Result<(String, Vec<u8>)> {
    let mut buffer = Vec::with_capacity(2048);
    let end = loop {
        if let Some(at) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            break at + 4;
        }
        ensure!(buffer.len() < MAX_HEAD, "the message head is too long");
        ensure!(stream.read_buf(&mut buffer).await? > 0, "the connection closed early");
    };
    let rest = buffer.split_off(end);
    // Header values may hold Latin-1 bytes; keep them one to one.
    Ok((buffer.iter().map(|byte| char::from(*byte)).collect(), rest))
}

fn latin1(text: &str) -> Vec<u8> {
    text.chars().map(|c| u8::try_from(u32::from(c)).unwrap_or(b'?')).collect()
}

async fn answer(stream: &mut TcpStream, status: &str, message: &str) {
    let body = format!(
        "{status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{message}",
        message.len()
    );
    let _ = stream.write_all(format!("HTTP/1.1 {body}").as_bytes()).await;
}

async fn connect(addrs: &[SocketAddr]) -> Result<TcpStream> {
    let mut last = anyhow!("no address");
    for addr in addrs {
        match tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(addr)).await {
            Ok(Ok(stream)) => {
                let _ = stream.set_nodelay(true);
                return Ok(stream);
            }
            Ok(Err(error)) => last = error.into(),
            Err(_) => last = anyhow!("no answer in {} s", CONNECT_TIMEOUT.as_secs()),
        }
    }
    Err(last)
}

async fn serve(mut client: TcpStream, reach: &SharedReach, upstream: Option<&Upstream>) -> Result<()> {
    let _ = client.set_nodelay(true);
    let (head, rest) = tokio::time::timeout(HEAD_TIMEOUT, read_head(&mut client)).await??;
    let (request, headers) = head.split_once("\r\n").context("no request line")?;
    let mut words = request.split(' ');
    let (method, target) = (words.next().unwrap_or_default(), words.next().unwrap_or_default());
    let tunnel = method == "CONNECT";
    let url = if tunnel { Url::parse(&format!("https://{target}/")) } else { Url::parse(target) };
    let url = match url {
        Ok(url) if tunnel || url.scheme() == "http" => url,
        _ => {
            answer(&mut client, "400 Bad Request", "Koko's browser only carries web requests.").await;
            return Ok(());
        }
    };
    let host = url.host_str().context("no host")?.to_owned();
    let port = if tunnel { target.rsplit_once(':').and_then(|(_, port)| port.parse().ok()) } else { url.port_or_known_default() }
        .context("no port")?;

    let page_file = {
        let files = locked(reach).files;
        files.is_some_and(|(own, path)| {
            own == port
                && !tunnel
                && matches!(method, "GET" | "HEAD")
                && place_of_host(&host) == Place::Local
                && url.path().starts_with(path)
        })
    };
    if locked(reach).blocked.iter().any(|entry| entry_covers(entry, &host, true)) {
        let reason = format!("{host} is on the blocked sites list");
        locked(reach).refuse(reason.clone());
        answer(&mut client, "403 Forbidden", &format!("Koko blocked this request: {reason}.")).await;
        return Ok(());
    }
    // Behind a company proxy, public names may only resolve there.
    let through = upstream.filter(|upstream| place_of_host(&host) == Place::Public && !upstream.skips(&host));
    let resolved = resolve(&host, port).await;
    let (addrs, place) = match (resolved, through) {
        (Ok(found), _) => found,
        (Err(_), Some(_)) => (Vec::new(), Place::Public),
        (Err(error), None) => {
            answer(&mut client, "502 Bad Gateway", &format!("Koko could not find {host}: {error}")).await;
            return Ok(());
        }
    };
    if !page_file {
        // A name nobody allowed that turns out to point inside is the rebinding trick, whatever the port.
        let hidden = place_of_host(&host) == Place::Public && matches!(place, Place::Local | Place::Private);
        let objection = {
            let reach = locked(reach);
            reach.objection(&host, place, port).or_else(|| {
                (hidden && !reach.everything && !reach.inside.contains(&site_name(&host))).then(|| {
                    format!("{host} points into this computer or its network and was not allowed. Open it with koko_browser_open to ask")
                })
            })
        };
        if let Some(reason) = objection {
            locked(reach).refuse(reason.clone());
            answer(&mut client, "403 Forbidden", &format!("Koko blocked this request: {reason}.")).await;
            return Ok(());
        }
    }
    let inside = matches!(place, Place::Local | Place::Private);
    if inside && !tunnel {
        let intruder = locked(reach).intruder(headers, &host, place);
        if let Some(reason) = intruder {
            locked(reach).refuse(reason.clone());
            answer(&mut client, "403 Forbidden", &format!("Koko blocked this request: {reason}.")).await;
            return Ok(());
        }
    }
    let through = through.filter(|_| place == Place::Public);
    let server = match through {
        Some(upstream) => match tokio::net::lookup_host(&upstream.addr).await {
            Ok(addrs) => connect(&addrs.collect::<Vec<_>>()).await,
            Err(error) => Err(error.into()),
        },
        None => connect(&addrs).await,
    };
    let mut server = match server {
        Ok(server) => server,
        Err(error) => {
            answer(&mut client, "502 Bad Gateway", &format!("Koko could not connect to {host}: {error}")).await;
            return Ok(());
        }
    };
    if tunnel {
        if let Some(upstream) = through {
            server
                .write_all(format!("CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n{}\r\n", upstream.auth_line()).as_bytes())
                .await?;
            let (reply, _) = tokio::time::timeout(CONNECT_TIMEOUT, read_head(&mut server)).await??;
            if reply.split(' ').nth(1) != Some("200") {
                answer(&mut client, "502 Bad Gateway", "The network's own proxy refused this site.").await;
                return Ok(());
            }
        }
        client.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await?;
        let mut rest = rest;
        if inside && locked(reach).outside {
            // A plain socket says who opened it in its first lines. An encrypted one does not, so it needs a page to
            // be open that may ask for this place.
            while rest.is_empty() {
                ensure!(tokio::time::timeout(HEAD_TIMEOUT, client.read_buf(&mut rest)).await?? > 0, "the connection closed early");
            }
            let refused = if rest[0] == 0x16 {
                locked(reach)
                    .open
                    .iter()
                    .all(|from| from.is_outside_of(place))
                    .then(|| format!("a page asked for {host}, an address on this computer or its network"))
            } else {
                while !rest.windows(4).any(|window| window == b"\r\n\r\n") {
                    ensure!(rest.len() < MAX_HEAD, "the message head is too long");
                    ensure!(tokio::time::timeout(HEAD_TIMEOUT, client.read_buf(&mut rest)).await?? > 0, "the connection closed early");
                }
                let head: String = rest.iter().map(|byte| char::from(*byte)).collect();
                locked(reach).intruder(&head, &host, place)
            };
            if let Some(reason) = refused {
                locked(reach).refuse(reason.clone());
                answer(&mut client, "403 Forbidden", &format!("Koko blocked this request: {reason}.")).await;
                return Ok(());
            }
        }
        server.write_all(&rest).await?;
        tokio::io::copy_bidirectional(&mut client, &mut server).await?;
        return Ok(());
    }

    // One request per connection: the head is rewritten to origin form and both sides are told to
    // close, so no second request can ride along to a server that was not checked for it.
    let path = match (through, url.query()) {
        (Some(_), _) => target.to_owned(),
        (None, Some(query)) => format!("{}?{query}", url.path()),
        (None, None) => url.path().to_owned(),
    };
    let mut forward = format!("{method} {path} HTTP/1.1\r\n{}", without_connection(headers));
    if let Some(upstream) = through {
        forward.push_str(&upstream.auth_line());
    }
    forward.push_str("Connection: close\r\n\r\n");
    server.write_all(&latin1(&forward)).await?;
    server.write_all(&rest).await?;
    let (mut from_client, mut to_client) = client.into_split();
    let (mut from_server, mut to_server) = server.into_split();
    let upload = async {
        let _ = tokio::io::copy(&mut from_client, &mut to_server).await;
        // The page went away: nothing more to answer.
        std::future::pending::<()>().await
    };
    let download = async {
        let mut buffer = Vec::with_capacity(4096);
        loop {
            let end = loop {
                if let Some(at) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
                    break at + 4;
                }
                if buffer.len() >= MAX_HEAD || from_server.read_buf(&mut buffer).await? == 0 {
                    bail!("the server sent no answer");
                }
            };
            let rest = buffer.split_off(end);
            let head: String = buffer.iter().map(|byte| char::from(*byte)).collect();
            let interim = head.split(' ').nth(1).is_some_and(|status| status.starts_with('1'));
            if interim {
                // 100 Continue and 103 Early Hints come before the answer proper.
                to_client.write_all(&latin1(&head)).await?;
                buffer = rest;
                continue;
            }
            let (status, headers) = head.split_once("\r\n").context("no status line")?;
            to_client.write_all(&latin1(&format!("{status}\r\n{}Connection: close\r\n\r\n", without_connection(headers)))).await?;
            to_client.write_all(&rest).await?;
            tokio::io::copy(&mut from_server, &mut to_client).await?;
            return Ok(());
        }
    };
    tokio::select! {
        done = download => done,
        () = upload => Ok(()),
    }
}

/// The header lines without the ones that belong to a single hop.
fn without_connection(headers: &str) -> String {
    headers
        .split("\r\n")
        .filter(|line| !line.is_empty())
        .filter(|line| {
            let name = line.split(':').next().unwrap_or_default().trim().to_ascii_lowercase();
            !matches!(name.as_str(), "connection" | "proxy-connection" | "keep-alive" | "proxy-authorization" | "te" | "upgrade")
        })
        .map(|line| format!("{line}\r\n"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_lead_where_they_say() {
        let place = |text: &str| place_of_host(text);
        for local in [
            "localhost",
            "app.localhost",
            "127.0.0.1",
            "127.9.9.9",
            "0.0.0.0",
            "[::1]",
            "[::]",
            "2130706433",
            "0x7f.1",
            "[::ffff:127.0.0.1]",
        ] {
            assert_eq!(place(local), Place::Local, "{local}");
        }
        for private in
            ["10.0.0.4", "172.16.0.1", "192.168.1.2", "100.64.0.1", "[fd12::1]", "printer.local", "db.internal", "[::ffff:10.0.0.1]"]
        {
            assert_eq!(place(private), Place::Private, "{private}");
        }
        for never in [
            "169.254.169.254",
            "169.254.1.1",
            "100.100.100.200",
            "168.63.129.16",
            "metadata.google.internal",
            "METADATA",
            "[fd00:ec2::254]",
            "[fe80::1]",
            "[::ffff:169.254.169.254]",
            "[64:ff9b::a9fe:a9fe]",
            "[2002:a9fe:a9fe::]",
            "224.0.0.1",
            "255.255.255.255",
            "0.1.2.3",
            "[ff02::1]",
        ] {
            assert_eq!(place(never), Place::Never, "{never}");
        }
        for public in ["example.com", "8.8.8.8", "[2606:4700::1111]", "198.18.0.7", "172.32.0.1", "notlocal", "local.example.com"] {
            assert_eq!(place(public), Place::Public, "{public}");
        }
    }

    #[test]
    fn saved_entries_cover_what_they_say() {
        assert!(entry_covers("example.com", "www.example.com", false));
        assert!(entry_covers("www.example.com", "example.com.", false));
        assert!(!entry_covers("example.com", "docs.example.com", false), "an allowance does not spread");
        assert!(entry_covers("example.com", "docs.example.com", true), "a block does");
        assert!(entry_covers("*.example.com", "docs.example.com", false));
        assert!(entry_covers("*.example.com", "example.com", false));
        assert!(!entry_covers("example.com", "badexample.com", true));
        assert!(!entry_covers("", "example.com", true));
        assert!(!entry_covers("*.", "example.com", true));
    }

    /// A server that keeps its connection open and counts the requests it sees.
    async fn origin() -> (u16, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen: Arc<Mutex<Vec<String>>> = Arc::default();
        let log = seen.clone();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let log = log.clone();
                tokio::spawn(async move {
                    while let Ok((head, _)) = read_head(&mut stream).await {
                        log.lock().unwrap().push(head);
                        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\nok").await;
                    }
                });
            }
        });
        (port, seen)
    }

    async fn ask(guard: &Guard, request: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", guard.port)).await.unwrap();
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut out = Vec::new();
        let _ = tokio::time::timeout(Duration::from_millis(1500), stream.read_to_end(&mut out)).await;
        String::from_utf8_lossy(&out).into_owned()
    }

    #[tokio::test]
    async fn carries_one_request_per_connection_in_origin_form() {
        let (port, seen) = origin().await;
        let reach = SharedReach::default();
        let guard = Guard::start_with(reach.clone(), None).await.unwrap();
        let one = format!(
            "GET http://localhost:{port}/a?b=1 HTTP/1.1\r\nHost: localhost:{port}\r\nProxy-Connection: keep-alive\r\nX-A: 1\r\n\r\n"
        );
        let reply = ask(&guard, &format!("{one}GET http://localhost:{port}/second HTTP/1.1\r\nHost: x\r\n\r\n")).await;
        assert!(
            reply.starts_with("HTTP/1.1 200 OK\r\n") && reply.contains("Connection: close") && !reply.contains("keep-alive"),
            "{reply}"
        );
        let first = seen.lock().unwrap()[0].clone();
        assert!(first.starts_with("GET /a?b=1 HTTP/1.1\r\n") && first.contains("X-A: 1") && first.contains("Connection: close"), "{first}");
        assert!(!first.to_lowercase().contains("proxy-connection"), "{first}");
    }

    #[tokio::test]
    async fn refuses_what_pages_may_not_reach_and_says_why() {
        let (port, seen) = origin().await;
        let reach = SharedReach::default();
        {
            let mut rules = locked(&reach);
            rules.own_ports.insert(port);
            rules.blocked = vec!["ads.example".into()];
        }
        let guard = Guard::start_with(reach.clone(), None).await.unwrap();
        for target in [
            format!("http://127.0.0.1:{port}/"),
            format!("http://127.0.0.1:{}/", guard.port),
            "http://169.254.169.254/latest/meta-data/".into(),
            "http://metadata.google.internal/".into(),
            "http://192.168.7.7/".into(),
            "http://localhost:6379/".into(),
            "http://cdn.ads.example/x.js".into(),
        ] {
            let reply = ask(&guard, &format!("GET {target} HTTP/1.1\r\nHost: h\r\n\r\n")).await;
            assert!(reply.starts_with("HTTP/1.1 403"), "{target}: {reply}");
        }
        for target in ["169.254.169.254:443", "10.1.2.3:443", "[::1]:22"] {
            let reply = ask(&guard, &format!("CONNECT {target} HTTP/1.1\r\nHost: h\r\n\r\n")).await;
            assert!(reply.starts_with("HTTP/1.1 403"), "{target}: {reply}");
        }
        assert!(seen.lock().unwrap().is_empty(), "nothing reached the server");
        let refusals = locked(&reach).take_refusals();
        assert!(
            refusals.iter().any(|line| line.contains("metadata")) && refusals.iter().any(|line| line.contains("blocked sites")),
            "{refusals:?}"
        );
        assert!(locked(&reach).take_refusals().is_empty());
        for bad in ["GET /relative HTTP/1.1\r\n\r\n", "GET ftp://example.com/ HTTP/1.1\r\n\r\n", "nonsense\r\n\r\n"] {
            assert!(!ask(&guard, bad).await.contains(" 200 "), "{bad}");
        }
    }

    #[tokio::test]
    async fn only_workspace_pages_are_open_on_kokos_own_port() {
        let (port, seen) = origin().await;
        let reach = SharedReach::default();
        {
            let mut rules = locked(&reach);
            rules.own_ports.insert(port);
            rules.files = Some((port, "/preview-files/"));
        }
        let guard = Guard::start_with(reach, None).await.unwrap();
        let get = |method: &str, path: &str| format!("{method} http://127.0.0.1:{port}{path} HTTP/1.1\r\nHost: h\r\n\r\n");
        assert!(ask(&guard, &get("GET", "/preview-files/t/a.html")).await.contains(" 200 "));
        for refused in [
            get("GET", "/rpc"),
            get("POST", "/preview-files/t/a.html"),
            get("GET", "/preview-files/../rpc"),
            format!("CONNECT 127.0.0.1:{port} HTTP/1.1\r\n\r\n"),
        ] {
            assert!(ask(&guard, &refused).await.contains(" 403 "), "{refused}");
        }
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_tunnel_carries_bytes_both_ways_and_ends_with_the_guard() {
        let (port, _) = origin().await;
        let guard = Guard::start_with(SharedReach::default(), None).await.unwrap();
        let mut stream = TcpStream::connect(("127.0.0.1", guard.port)).await.unwrap();
        stream.write_all(format!("CONNECT localhost:{port} HTTP/1.1\r\nHost: h\r\n\r\n").as_bytes()).await.unwrap();
        let (head, _) = read_head(&mut stream).await.unwrap();
        assert!(head.starts_with("HTTP/1.1 200"));
        for _ in 0..2 {
            stream.write_all(b"GET / HTTP/1.1\r\n\r\n").await.unwrap();
            let (head, mut body) = read_head(&mut stream).await.unwrap();
            assert!(head.contains("200 OK"));
            while body.len() < 2 {
                stream.read_buf(&mut body).await.unwrap();
            }
        }
        drop(guard);
        let mut byte = [0; 1];
        let ended = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut byte)).await.expect("the tunnel closes with its guard");
        assert!(matches!(ended, Ok(0) | Err(_)));
    }

    /// An encrypted connection names nobody, so it goes by the pages that are open: a device on the network, or a page
    /// of this computer, opens over https after the internet was seen, and a page of the internet alone reaches neither.
    #[tokio::test]
    async fn an_encrypted_way_in_needs_a_page_from_inside() {
        let (port, _) = origin().await;
        for (open, passes) in
            [(vec![Place::Public], false), (vec![Place::Public, Place::Private], false), (vec![Place::Public, Place::Local], true)]
        {
            let reach = SharedReach::default();
            locked(&reach).outside = true;
            locked(&reach).open = open.iter().copied().collect();
            let guard = Guard::start_with(reach.clone(), None).await.unwrap();
            let mut stream = TcpStream::connect(("127.0.0.1", guard.port)).await.unwrap();
            stream.write_all(format!("CONNECT localhost:{port} HTTP/1.1\r\nHost: h\r\n\r\n").as_bytes()).await.unwrap();
            read_head(&mut stream).await.unwrap();
            // The first byte of a TLS greeting; the server here answers the rest as plain text.
            stream.write_all(b"\x16 / HTTP/1.1\r\n\r\n").await.unwrap();
            let (head, _) = read_head(&mut stream).await.unwrap();
            assert_eq!(head.contains("200 OK"), passes, "{open:?}: {head}");
            assert_eq!(locked(&reach).take_refusals().is_empty(), passes);
        }
        assert!(!Place::Private.is_outside_of(Place::Private), "a device on the network opens its own pages");
    }

    #[test]
    fn reads_the_company_proxy_from_the_environment() {
        let proxy = Upstream::parse("http://me:p%40ss@proxy.corp:3128", "localhost, .corp,10.0.0.0/8").unwrap();
        assert_eq!(proxy.addr, "proxy.corp:3128");
        assert_eq!(proxy.authorization.as_deref(), Some("Basic bWU6cEBzcw=="));
        assert!(proxy.skips("git.corp") && !proxy.skips("example.com"));
        assert_eq!(Upstream::parse("proxy:8080", "").unwrap().addr, "proxy:8080");
        assert!(Upstream::parse("socks5://proxy:1080", "").is_none());
    }
}

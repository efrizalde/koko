//! `/preview-proxy/{ticket}/{*path}`: forward a page from a dev server on the
//! daemon host so a remote client (or the desktop relay) can show it.
//!
//! The ticket is the only capability. It fixes the target to
//! `127.0.0.1:{port}` or `[::1]:{port}` on this machine; nothing in the
//! request (path, headers, query) can choose another host or port. The route
//! never reads the daemon bearer. Responses lose `X-Frame-Options` and CSP `frame-ancestors` so
//! the Preview panel can frame them, `Location` headers that point back at
//! the dev server become root-relative, and `Set-Cookie` `Domain=` is dropped.
//! The previewed app's own `Cookie` and `Authorization` are forwarded; only
//! values that are Koko credentials (header, cookie or query parameter) are removed.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::OnceLock;
use std::time::Duration;

use axum::body::Body;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{FromRequestParts as _, Request, State};
use axum::http::header::{self, HeaderMap, HeaderName, HeaderValue};
use axum::http::{Method, StatusCode};
use axum::response::{IntoResponse, Response};
use futures::{SinkExt as _, StreamExt as _};
use tokio::net::TcpStream;

use super::tickets::TicketKind;
use crate::state::AppState;

const PREFIX: &str = "/preview-proxy/";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const IDLE_TIMEOUT: Duration = Duration::from_secs(30);

const HOP_BY_HOP: [&str; 8] =
    ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];

/// The loopback address a dev server on `port` answers on, if it is listening.
/// `previews.open` calls this when minting a proxy ticket.
pub async fn listener_addr(port: u16) -> Option<SocketAddr> {
    loopback_socket(port).await?.peer_addr().ok()
}

async fn loopback_socket(port: u16) -> Option<TcpStream> {
    for ip in [IpAddr::V4(Ipv4Addr::LOCALHOST), IpAddr::V6(Ipv6Addr::LOCALHOST)] {
        if let Ok(Ok(socket)) = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(SocketAddr::new(ip, port))).await {
            return Some(socket);
        }
    }
    None
}

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .resolve_to_addrs("localhost", &[SocketAddr::from((Ipv4Addr::LOCALHOST, 0)), SocketAddr::from((Ipv6Addr::LOCALHOST, 0))])
            .connect_timeout(CONNECT_TIMEOUT)
            .read_timeout(IDLE_TIMEOUT)
            .build()
            .expect("proxy client")
    })
}

/// Split `/preview-proxy/{ticket}{rest}` into the ticket and the forwarded
/// path-and-query (always starting with `/`).
fn split_target(path_and_query: &str) -> Option<(&str, String)> {
    let rest = path_and_query.strip_prefix(PREFIX)?;
    let end = rest.find(['/', '?']).unwrap_or(rest.len());
    let (ticket, tail) = rest.split_at(end);
    let tail = if tail.is_empty() {
        "/".to_string()
    } else if tail.starts_with('?') {
        format!("/{tail}")
    } else {
        tail.to_string()
    };
    (!ticket.is_empty()).then_some((ticket, tail))
}

fn is_hop_header(name: &HeaderName, connection_tokens: &[String]) -> bool {
    HOP_BY_HOP.contains(&name.as_str()) || connection_tokens.iter().any(|token| token == name.as_str())
}

fn connection_tokens(headers: &HeaderMap) -> Vec<String> {
    headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(|token| token.trim().to_ascii_lowercase())
        .filter(|token| !token.is_empty())
        .collect()
}

/// Whether a value is a Koko credential that must never reach a dev server.
pub type IsSecret<'a> = &'a (dyn Fn(&str) -> bool + Sync);

pub(crate) fn filter_cookie(cookie: &str, is_secret: IsSecret) -> Option<String> {
    let kept: Vec<&str> = cookie
        .split(';')
        .map(str::trim)
        .filter(|pair| !pair.is_empty() && !is_secret(pair.split_once('=').map_or(*pair, |(_, value)| value.trim_matches('"'))))
        .collect();
    (!kept.is_empty()).then(|| kept.join("; "))
}

fn filter_query(target: &str, is_secret: IsSecret) -> String {
    let Some((path, query)) = target.split_once('?') else { return target.to_string() };
    let kept: Vec<&str> = query.split('&').filter(|pair| !is_secret(pair.split_once('=').map_or("", |(_, value)| value))).collect();
    if kept.is_empty() { path.to_string() } else { format!("{path}?{}", kept.join("&")) }
}

fn is_secret_authorization(value: &str, is_secret: IsSecret) -> bool {
    let token = value.split_once(' ').map_or(value, |(_, rest)| rest).trim();
    is_secret(token)
}

/// Request headers for the dev server: no hop-by-hop, no Koko credentials
/// (the app's own `Cookie` / `Authorization` pass), `Host` / `Origin` /
/// `Referer` pointing at `localhost:{port}`.
pub fn upstream_request_headers(incoming: &HeaderMap, port: u16, is_secret: IsSecret) -> HeaderMap {
    let tokens = connection_tokens(incoming);
    let origin = format!("http://localhost:{port}");
    let mut out = HeaderMap::new();
    for (name, value) in incoming {
        if is_hop_header(name, &tokens)
            || matches!(name.as_str(), "cookie" | "host" | "origin" | "referer")
            || name.as_str().starts_with("sec-websocket-")
            // What the relay tells this daemon about a page is for this daemon, never for the dev server.
            || name.as_str() == crate::network::relay_pages::PREFIX_HEADER
            || name.as_str() == crate::network::relay_pages::LOCAL_MARK_HEADER
        {
            continue;
        }
        if name == header::AUTHORIZATION && value.to_str().map_or(true, |v| is_secret_authorization(v, is_secret)) {
            continue;
        }
        out.append(name.clone(), value.clone());
    }
    let cookies: Vec<&str> = incoming.get_all(header::COOKIE).iter().filter_map(|v| v.to_str().ok()).collect();
    if let Some(cookie) = filter_cookie(&cookies.join("; "), is_secret).and_then(|c| HeaderValue::from_str(&c).ok()) {
        out.insert(header::COOKIE, cookie);
    }
    out.insert(header::HOST, HeaderValue::from_str(&format!("localhost:{port}")).expect("host"));
    if incoming.contains_key(header::ORIGIN) {
        out.insert(header::ORIGIN, HeaderValue::from_str(&origin).expect("origin"));
    }
    if incoming.contains_key(header::REFERER) {
        out.insert(header::REFERER, HeaderValue::from_str(&format!("{origin}/")).expect("referer"));
    }
    out
}

/// `Location` values that point at the dev server become root-relative.
pub fn rewrite_location(location: &str, port: u16) -> String {
    for host in ["localhost", "127.0.0.1", "[::1]", "0.0.0.0"] {
        for scheme in ["http", "https"] {
            let origin = format!("{scheme}://{host}:{port}");
            if let Some(rest) = location.strip_prefix(&origin)
                && (rest.is_empty() || rest.starts_with(['/', '?', '#']))
            {
                return match rest.chars().next() {
                    None => "/".to_string(),
                    Some('/') => rest.to_string(),
                    Some(_) => format!("/{rest}"),
                };
            }
        }
    }
    location.to_string()
}

/// Drop unsafe redirect targets (`javascript:`, `data:`, `file:`, metadata endpoints, or
/// restricted local service ports), including obfuscated control chars, protocol-relative URLs,
/// trailing-dot hosts, and IPv4-mapped IPv6 literals; rewrite dev-server loopback URLs to root-relative.
pub fn sanitize_location(location: &str, port: u16) -> Option<String> {
    let trimmed = location.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b.is_ascii_control() || b == b'\\') {
        return None;
    }
    let rewritten = rewrite_location(trimmed, port);
    let base = reqwest::Url::parse("http://preview.invalid/").ok()?;
    let parsed = reqwest::Url::parse(&rewritten).or_else(|_| base.join(&rewritten)).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    if let Some(host) = parsed.host_str() {
        let normalized_host = host.strip_prefix('[').and_then(|s| s.strip_suffix(']')).unwrap_or(host).trim_end_matches('.');
        let h_lower = normalized_host.to_ascii_lowercase();
        if h_lower == "metadata.google.internal" {
            return None;
        }
        if let Ok(ip) = normalized_host.parse::<IpAddr>() {
            let canonical_ip = match ip {
                IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(IpAddr::V6(v6), IpAddr::V4),
                v4 => v4,
            };
            let is_metadata_ip = match canonical_ip {
                IpAddr::V4(v4) => v4.is_link_local(),
                IpAddr::V6(v6) => v6 == "fd00:ec2::254".parse::<Ipv6Addr>().expect("valid ec2 metadata ipv6"),
            };
            if is_metadata_ip {
                return None;
            }
            if crate::previews::probe::is_local_or_private_ip(canonical_ip)
                && let Some(p) = parsed.port_or_known_default()
                && crate::previews::is_restricted_service_port(p)
            {
                return None;
            }
        } else if crate::previews::is_local_or_private_host(&h_lower)
            && let Some(p) = parsed.port_or_known_default()
            && crate::previews::is_restricted_service_port(p)
        {
            return None;
        }
    }
    Some(rewritten)
}

/// Remove `frame-ancestors` from a CSP value; `None` if nothing is left.
pub fn strip_frame_ancestors(csp: &str) -> Option<String> {
    let kept: Vec<&str> = csp.split(';').map(str::trim).filter(|d| !d.is_empty() && super::probe::frame_ancestors(d).is_none()).collect();
    (!kept.is_empty()).then(|| kept.join("; "))
}

/// Response headers for the client. Security-sensitive headers (`location`, `set-cookie`,
/// `content-security-policy`) fail closed (dropped rather than echoed raw if non-ASCII or rejected).
pub fn client_response_headers(upstream: &HeaderMap, port: u16, ticket: &str) -> HeaderMap {
    let tokens = connection_tokens(upstream);
    let mut out = HeaderMap::new();
    let cookie_scope = format!("/preview-proxy/{ticket}/");
    for (name, value) in upstream {
        if is_hop_header(name, &tokens)
            || matches!(name.as_str(), "x-frame-options" | "cache-control" | "referrer-policy" | "x-content-type-options")
        {
            continue;
        }
        match name.as_str() {
            "content-security-policy" => {
                let Some(csp) = value.to_str().ok().and_then(strip_frame_ancestors) else { continue };
                let Ok(hv) = HeaderValue::from_str(&csp) else { continue };
                out.append(name.clone(), hv);
            }
            "location" => {
                let Some(safe) = value.to_str().ok().and_then(|loc| sanitize_location(loc, port)) else { continue };
                let Ok(hv) = HeaderValue::from_str(&safe) else { continue };
                out.append(name.clone(), hv);
            }
            "set-cookie" => {
                let Some(cookie) =
                    value.to_str().ok().and_then(|cookie| crate::network::relay::scoped_set_cookie(cookie, &cookie_scope, false, None))
                else {
                    continue;
                };
                let Ok(hv) = HeaderValue::from_str(&cookie) else { continue };
                out.append(name.clone(), hv);
            }
            _ => {
                out.append(name.clone(), value.clone());
            }
        }
    }
    out.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    out.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    out.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    out
}

fn plain(status: StatusCode, message: &'static str) -> Response {
    (
        status,
        [(header::CACHE_CONTROL, "no-store"), (header::REFERRER_POLICY, "no-referrer"), (header::X_CONTENT_TYPE_OPTIONS, "nosniff")],
        message,
    )
        .into_response()
}

/// Whether `value` is a live Koko credential, which must never reach a dev server.
pub(crate) fn is_koko_credential(state: &AppState, value: &str) -> bool {
    value.starts_with("kyb_") && crate::auth::authenticate(&state.store, value).ok().flatten().is_some()
}

/// Axum handler for every method on `/preview-proxy/{ticket}` and below.
pub async fn serve(State(state): State<AppState>, request: Request) -> Response {
    let is_secret = |value: &str| is_koko_credential(&state, value);
    handle(&state.previews, request, &is_secret).await
}

/// The route's logic over just the ticket store (so tests need no daemon).
pub async fn handle(tickets: &super::tickets::PreviewTickets, request: Request, is_secret: IsSecret<'_>) -> Response {
    let path_and_query = request.uri().path_and_query().map(|p| p.as_str().to_string()).unwrap_or_default();
    let Some((ticket, target)) = split_target(&path_and_query) else { return plain(StatusCode::NOT_FOUND, "not found") };
    let Some(info) = tickets.lookup(ticket) else { return plain(StatusCode::NOT_FOUND, "not found") };
    let TicketKind::Proxy { port } = info.kind else { return plain(StatusCode::NOT_FOUND, "not found") };

    let is_upgrade =
        request.headers().get(header::UPGRADE).and_then(|v| v.to_str().ok()).is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
    if is_upgrade {
        return upgrade(request, port, target, is_secret).await;
    }
    forward(request, port, ticket, target, is_secret).await
}

async fn forward(request: Request, port: u16, ticket: &str, target: String, is_secret: IsSecret<'_>) -> Response {
    let target = filter_query(&target, is_secret);
    // Resolve this fixed name exclusively to loopback; the request itself connects once.
    let host = "localhost";
    // The target always starts with `/`, so it cannot change the authority.
    let Ok(url) = reqwest::Url::parse(&format!("http://{host}:{port}{target}")) else {
        return plain(StatusCode::BAD_REQUEST, "bad request");
    };
    if url.port() != Some(port) || url.host_str() != Some(host) {
        return plain(StatusCode::BAD_REQUEST, "bad request");
    }
    let (parts, body) = request.into_parts();
    let headers = upstream_request_headers(&parts.headers, port, is_secret);
    let mut builder = client().request(parts.method.clone(), url).headers(headers);
    if !matches!(parts.method, Method::GET | Method::HEAD) {
        builder = builder.body(reqwest::Body::wrap_stream(body.into_data_stream()));
    }
    match builder.send().await {
        Ok(upstream) => {
            let status = upstream.status();
            let headers = client_response_headers(upstream.headers(), port, ticket);
            let mut response = Response::new(Body::from_stream(upstream.bytes_stream()));
            *response.status_mut() = status;
            *response.headers_mut() = headers;
            response
        }
        Err(error) if error.is_timeout() => plain(StatusCode::GATEWAY_TIMEOUT, "The server didn't answer."),
        Err(_) => plain(StatusCode::BAD_GATEWAY, "The server isn't answering."),
    }
}

async fn upgrade(request: Request, port: u16, target: String, is_secret: IsSecret<'_>) -> Response {
    let target = filter_query(&target, is_secret);
    let (mut parts, _body) = request.into_parts();
    let requested: Vec<String> = parts
        .headers
        .get_all("sec-websocket-protocol")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .collect();
    let app_headers = upstream_request_headers(&parts.headers, port, is_secret);
    let socket = match WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
        Ok(socket) => socket,
        Err(rejection) => return rejection.into_response(),
    };
    socket.protocols(requested.clone()).on_upgrade(move |client| async move { pump(client, port, target, requested, app_headers).await })
}

fn close_reason(code: u16, reason: &'static str) -> Message {
    Message::Close(Some(CloseFrame { code, reason: reason.into() }))
}

async fn pump(mut client: WebSocket, port: u16, target: String, protocols: Vec<String>, app_headers: HeaderMap) {
    use tokio_tungstenite::tungstenite::{self, client::IntoClientRequest as _};
    let Some(socket) = loopback_socket(port).await else {
        let _ = client.send(close_reason(1011, "upstream unavailable")).await;
        return;
    };
    let upstream = async {
        let mut request = format!("ws://localhost:{port}{target}").into_client_request().ok()?;
        let headers = request.headers_mut();
        headers.insert(header::HOST, HeaderValue::from_str(&format!("localhost:{port}")).ok()?);
        headers.insert(header::ORIGIN, HeaderValue::from_str(&format!("http://localhost:{port}")).ok()?);
        for name in [header::COOKIE, header::AUTHORIZATION] {
            if let Some(value) = app_headers.get(&name) {
                headers.insert(name, value.clone());
            }
        }
        if !protocols.is_empty() {
            headers.insert("sec-websocket-protocol", HeaderValue::from_str(&protocols.join(", ")).ok()?);
        }
        tokio::time::timeout(CONNECT_TIMEOUT, tokio_tungstenite::client_async(request, socket)).await.ok()?.ok()
    };
    let Some((upstream, _)) = upstream.await else {
        let _ = client.send(close_reason(1011, "upstream unavailable")).await;
        return;
    };
    let (mut up_tx, mut up_rx) = upstream.split();
    let (mut down_tx, mut down_rx) = client.split();
    loop {
        tokio::select! {
            message = down_rx.next() => {
                let Some(Ok(message)) = message else { break };
                let converted = match message {
                    Message::Text(text) => tungstenite::Message::text(text.as_str().to_owned()),
                    Message::Binary(bytes) => tungstenite::Message::binary(bytes),
                    Message::Ping(bytes) => tungstenite::Message::Ping(bytes),
                    Message::Pong(bytes) => tungstenite::Message::Pong(bytes),
                    Message::Close(frame) => {
                        let _ = up_tx.send(tungstenite::Message::Close(frame.map(|f| tungstenite::protocol::CloseFrame {
                            code: f.code.into(),
                            reason: f.reason.as_str().to_owned().into(),
                        }))).await;
                        break;
                    }
                };
                if up_tx.send(converted).await.is_err() { break }
            }
            message = up_rx.next() => {
                let Some(Ok(message)) = message else { break };
                let converted = match message {
                    tungstenite::Message::Text(text) => Message::text(text.as_str().to_owned()),
                    tungstenite::Message::Binary(bytes) => Message::Binary(bytes),
                    tungstenite::Message::Ping(bytes) => Message::Ping(bytes),
                    tungstenite::Message::Pong(bytes) => Message::Pong(bytes),
                    tungstenite::Message::Close(frame) => {
                        let _ = down_tx.send(Message::Close(frame.map(|f| CloseFrame {
                            code: u16::from(f.code),
                            reason: f.reason.as_str().to_owned().into(),
                        }))).await;
                        break;
                    }
                    tungstenite::Message::Frame(_) => continue,
                };
                if down_tx.send(converted).await.is_err() { break }
            }
        }
    }
    let _ = up_tx.close().await;
    let _ = down_tx.close().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::previews::tickets::PreviewTickets;
    use axum::Router;
    use axum::extract::ws::WebSocketUpgrade;
    use axum::routing::{any, get};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::net::TcpListener;
    use uuid::Uuid;

    async fn bind(app: Router) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        port
    }

    /// A stand-in dev server.
    async fn dev_server() -> u16 {
        let app = Router::new()
            .route(
                "/headers",
                get(|headers: HeaderMap| async move {
                    let pick = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("-").to_string();
                    let body = format!(
                        "host={};origin={};referer={};auth={};cookie={};conn={}",
                        pick("host"),
                        pick("origin"),
                        pick("referer"),
                        pick("authorization"),
                        pick("cookie"),
                        pick("x-hop")
                    );
                    (
                        [
                            ("x-frame-options", "DENY"),
                            ("content-security-policy", "default-src 'self'; frame-ancestors 'none'; img-src *"),
                            ("set-cookie", "sid=1; Domain=localhost; Path=/; HttpOnly"),
                            ("x-keep", "yes"),
                        ],
                        body,
                    )
                }),
            )
            .route(
                "/redirect-abs",
                get(|headers: HeaderMap| async move {
                    let host = headers.get("host").unwrap().to_str().unwrap().to_string();
                    (StatusCode::FOUND, [("location", format!("http://{host}/next?x=1"))])
                }),
            )
            .route("/redirect-other", get(|| async { (StatusCode::FOUND, [("location", "http://example.com/x")]) }))
            .route("/redirect-unsafe-js", get(|| async { (StatusCode::FOUND, [("location", "javascript:alert(1)")]) }))
            .route("/redirect-unsafe-redis", get(|| async { (StatusCode::FOUND, [("location", "http://127.0.0.1:6379/")]) }))
            .route("/query", get(|uri: axum::http::Uri| async move { uri.query().unwrap_or("").to_string() }))
            .route("/post", axum::routing::post(|body: String| async move { format!("got:{body}") }))
            .route(
                "/ws",
                get(|headers: HeaderMap, ws: WebSocketUpgrade| async move {
                    let pick = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("-").to_string();
                    let hello = format!("host={};origin={}", pick("host"), pick("origin"));
                    ws.protocols(["vite-hmr"]).on_upgrade(move |mut socket| async move {
                        let _ = socket.send(Message::text(hello)).await;
                        while let Some(Ok(message)) = socket.recv().await {
                            if matches!(message, Message::Text(_) | Message::Binary(_)) && socket.send(message).await.is_err() {
                                break;
                            }
                        }
                    })
                }),
            );
        bind(app).await
    }

    struct Rig {
        tickets: Arc<PreviewTickets>,
        proxy: u16,
    }

    async fn rig() -> Rig {
        let tickets = Arc::new(PreviewTickets::new());
        let app = Router::new()
            .route("/preview-proxy/{ticket}", any(handler))
            .route("/preview-proxy/{ticket}/", any(handler))
            .route("/preview-proxy/{ticket}/{*path}", any(handler))
            .with_state(tickets.clone());
        Rig { proxy: bind(app).await, tickets }
    }

    async fn handler(State(tickets): State<Arc<PreviewTickets>>, request: Request) -> Response {
        handle(&tickets, request, &|v: &str| v == "kyb_daemon").await
    }

    impl Rig {
        fn ticket(&self, port: u16) -> String {
            self.tickets.mint(TicketKind::Proxy { port }, Uuid::new_v4(), None)
        }
        fn url(&self, ticket: &str, path: &str) -> String {
            format!("http://127.0.0.1:{}/preview-proxy/{ticket}{path}", self.proxy)
        }
    }

    fn http() -> reqwest::Client {
        reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).no_proxy().build().unwrap()
    }

    #[tokio::test]
    async fn http_passthrough_rewrites_headers_and_strips_credentials() {
        let dev = dev_server().await;
        let rig = rig().await;
        let ticket = rig.ticket(dev);
        let response = http()
            .get(rig.url(&ticket, "/headers"))
            .header("authorization", "Bearer kyb_daemon")
            .header("cookie", "koko=kyb_daemon")
            .header("origin", format!("http://127.0.0.1:{}", rig.proxy))
            .header("referer", format!("http://127.0.0.1:{}/preview-proxy/{ticket}/x", rig.proxy))
            .header("connection", "x-hop")
            .header("x-hop", "1")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let headers = response.headers().clone();
        assert!(headers.get("x-frame-options").is_none(), "XFO stripped");
        let csp = headers.get("content-security-policy").unwrap().to_str().unwrap();
        assert_eq!(csp, "default-src 'self'; img-src *");
        assert!(!csp.contains("frame-ancestors"));
        let cookie = headers.get("set-cookie").unwrap().to_str().unwrap();
        assert!(!cookie.to_ascii_lowercase().contains("domain"), "{cookie}");
        assert!(cookie.contains("sid=1") && cookie.contains("HttpOnly") && cookie.contains(&format!("Path=/preview-proxy/{ticket}/")));
        assert_eq!(headers.get(header::CACHE_CONTROL).unwrap(), "no-store");
        assert_eq!(headers.get(header::REFERRER_POLICY).unwrap(), "no-referrer");
        assert_eq!(headers.get(header::X_CONTENT_TYPE_OPTIONS).unwrap(), "nosniff");
        assert_eq!(headers.get("x-keep").unwrap(), "yes");
        let body = response.text().await.unwrap();
        assert_eq!(
            body,
            format!("host=localhost:{dev};origin=http://localhost:{dev};referer=http://localhost:{dev}/;auth=-;cookie=-;conn=-")
        );
    }

    #[tokio::test]
    async fn app_cookie_and_authorization_pass_but_koko_credentials_do_not() {
        let dev = dev_server().await;
        let rig = rig().await;
        let ticket = rig.ticket(dev);
        let body = http()
            .get(rig.url(&ticket, "/headers?token=kyb_daemon&keep=1"))
            .header("authorization", "Bearer app-token")
            .header("cookie", "sid=abc; koko=kyb_daemon; theme=dark")
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(body.contains("auth=Bearer app-token;cookie=sid=abc; theme=dark;"), "{body}");
        let query = http().get(rig.url(&ticket, "/query?token=kyb_daemon&keep=1")).send().await.unwrap().text().await.unwrap();
        assert_eq!(query, "keep=1");
        // The daemon token as Authorization is removed, even alone.
        let body = http()
            .get(rig.url(&ticket, "/headers"))
            .header("authorization", "Bearer kyb_daemon")
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(body.contains("auth=-;"), "{body}");
        // Set-Cookie from the app reaches the client.
        let response = http().get(rig.url(&ticket, "/headers")).send().await.unwrap();
        assert!(response.headers().get("set-cookie").is_some());
    }

    #[tokio::test]
    async fn location_pointing_at_the_dev_server_becomes_relative() {
        let dev = dev_server().await;
        let rig = rig().await;
        let ticket = rig.ticket(dev);
        let response = http().get(rig.url(&ticket, "/redirect-abs")).send().await.unwrap();
        assert_eq!(response.status(), 302, "redirects are not followed");
        assert_eq!(response.headers().get("location").unwrap(), "/next?x=1");
        let other = http().get(rig.url(&ticket, "/redirect-other")).send().await.unwrap();
        assert_eq!(other.headers().get("location").unwrap(), "http://example.com/x");
        for path in ["/redirect-unsafe-js", "/redirect-unsafe-redis"] {
            let blocked = http().get(rig.url(&ticket, path)).send().await.unwrap();
            assert_eq!(blocked.status(), 302);
            assert!(blocked.headers().get("location").is_none(), "{path} must drop unsafe Location");
            assert_eq!(blocked.headers()[header::CACHE_CONTROL], "no-store");
            assert_eq!(blocked.headers()[header::REFERRER_POLICY], "no-referrer");
            assert_eq!(blocked.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        }
    }

    #[tokio::test]
    async fn request_bodies_stream_upstream() {
        let dev = dev_server().await;
        let rig = rig().await;
        let ticket = rig.ticket(dev);
        let response = http().post(rig.url(&ticket, "/post")).body("payload").send().await.unwrap();
        assert_eq!(response.text().await.unwrap(), "got:payload");
    }

    #[tokio::test]
    async fn ticket_is_bound_to_its_port_and_host() {
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        let other = bind(Router::new().fallback(move || {
            let counter = counter.clone();
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                "other"
            }
        }))
        .await;
        let dev = dev_server().await;
        let rig = rig().await;
        let ticket = rig.ticket(dev);
        // Paths that try to name another authority still land on the ticket's port.
        for path in [format!("//127.0.0.1:{other}/headers"), format!("/@127.0.0.1:{other}/"), format!("/..%2f..%2f127.0.0.1:{other}")] {
            let response = http().get(rig.url(&ticket, &path)).send().await.unwrap();
            assert_ne!(response.text().await.unwrap(), "other", "{path}");
        }
        // The Host header cannot redirect the request either.
        http().get(rig.url(&ticket, "/headers")).header("host", format!("127.0.0.1:{other}")).send().await.unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 0, "unlisted port must never be contacted");
    }

    #[tokio::test]
    async fn unknown_wrong_kind_and_closed_port_tickets_fail() {
        let rig = rig().await;
        assert_eq!(http().get(rig.url("nope", "/")).send().await.unwrap().status(), 404);
        let files = rig.tickets.mint(TicketKind::Files { root: std::env::temp_dir() }, Uuid::new_v4(), None);
        assert_eq!(http().get(rig.url(&files, "/")).send().await.unwrap().status(), 404);
        let closed = {
            let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            l.local_addr().unwrap().port()
        };
        let ticket = rig.ticket(closed);
        // Windows takes about as long to refuse a closed loopback port as the connect timeout, so it may answer 504.
        let status = http().get(rig.url(&ticket, "/")).send().await.unwrap().status();
        assert!(status == 502 || (cfg!(windows) && status == 504), "{status}");
        // The daemon token is never a credential for this route.
        assert_eq!(
            http().get(rig.url("daemon-token", "/")).header("authorization", "Bearer daemon-token").send().await.unwrap().status(),
            404
        );
        rig.tickets.revoke(&ticket);
        assert_eq!(http().get(rig.url(&ticket, "/")).send().await.unwrap().status(), 404);
    }

    #[tokio::test]
    async fn websocket_echoes_with_subprotocol_and_rewritten_headers() {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;
        let dev = dev_server().await;
        let rig = rig().await;
        let ticket = rig.ticket(dev);
        let mut request = format!("ws://127.0.0.1:{}/preview-proxy/{ticket}/ws?token=abc", rig.proxy).into_client_request().unwrap();
        request.headers_mut().insert("sec-websocket-protocol", HeaderValue::from_static("vite-hmr"));
        request.headers_mut().insert("origin", HeaderValue::from_str(&format!("http://127.0.0.1:{}", rig.proxy)).unwrap());
        let (mut socket, response) = tokio_tungstenite::connect_async(request).await.unwrap();
        assert_eq!(response.headers().get("sec-websocket-protocol").unwrap(), "vite-hmr");
        let hello = socket.next().await.unwrap().unwrap();
        assert_eq!(hello.into_text().unwrap().as_str(), format!("host=localhost:{dev};origin=http://localhost:{dev}"));
        socket.send(tokio_tungstenite::tungstenite::Message::text("ping-1")).await.unwrap();
        assert_eq!(socket.next().await.unwrap().unwrap().into_text().unwrap().as_str(), "ping-1");
        socket.send(tokio_tungstenite::tungstenite::Message::binary(vec![1u8, 2, 3])).await.unwrap();
        assert_eq!(socket.next().await.unwrap().unwrap().into_data().as_ref(), &[1, 2, 3]);
        socket.close(None).await.unwrap();
    }

    #[tokio::test]
    async fn websocket_to_a_dead_port_closes_with_1011() {
        let rig = rig().await;
        let closed = {
            let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            l.local_addr().unwrap().port()
        };
        let ticket = rig.ticket(closed);
        let (mut socket, _) =
            tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{}/preview-proxy/{ticket}/ws", rig.proxy)).await.unwrap();
        match socket.next().await {
            Some(Ok(tokio_tungstenite::tungstenite::Message::Close(Some(frame)))) => {
                assert_eq!(u16::from(frame.code), 1011);
                assert_eq!(frame.reason.as_str(), "upstream unavailable");
            }
            other => panic!("expected close 1011, got {other:?}"),
        }
    }

    #[test]
    fn rewriting_helpers() {
        assert_eq!(rewrite_location("http://localhost:5173", 5173), "/");
        assert_eq!(rewrite_location("http://127.0.0.1:5173/a?b=1#c", 5173), "/a?b=1#c");
        assert_eq!(rewrite_location("http://localhost:51733/a", 5173), "http://localhost:51733/a");
        assert_eq!(rewrite_location("/already", 5173), "/already");
        assert!(sanitize_location("javascript:alert(1)", 5173).is_none());
        assert!(sanitize_location("java\tscript:alert(1)", 5173).is_none());
        assert!(sanitize_location("\x01javascript:alert(1)", 5173).is_none());
        assert!(sanitize_location("//127.0.0.1:6379/", 5173).is_none());
        assert!(sanitize_location("//169.254.169.254/latest/meta-data", 5173).is_none());
        assert!(sanitize_location("http://169.254.169.254/latest/meta-data", 5173).is_none());
        assert!(sanitize_location("http://[::ffff:127.0.0.1]:6379/", 5173).is_none());
        assert!(sanitize_location("http://[::ffff:169.254.169.254]/", 5173).is_none());
        assert!(sanitize_location("http://localhost.:6379/", 5173).is_none());
        assert!(sanitize_location("http://127.0.0.1.:6379/", 5173).is_none());
        assert!(sanitize_location("http://metadata.google.internal./", 5173).is_none());
        assert!(sanitize_location("http://127.0.0.1:6379/", 5173).is_none());
        assert_eq!(sanitize_location("http://localhost:5173/next", 5173).as_deref(), Some("/next"));
        assert_eq!(sanitize_location("/next?x=1", 5173).as_deref(), Some("/next?x=1"));
        assert_eq!(strip_frame_ancestors("frame-ancestors 'self'"), None);
        assert_eq!(split_target("/preview-proxy/abc?x=1"), Some(("abc", "/?x=1".to_string())));
        assert_eq!(split_target("/preview-proxy/abc/a/b?c"), Some(("abc", "/a/b?c".to_string())));

        // Non-ASCII / malformed Location, Set-Cookie, and CSP headers are dropped fail-closed.
        let mut upstream = HeaderMap::new();
        upstream.insert(header::LOCATION, HeaderValue::from_bytes(b"javascript:alert('\x80')").unwrap());
        upstream.insert(header::SET_COOKIE, HeaderValue::from_bytes(b"sid=1; Domain=evil.com; val=\x80").unwrap());
        upstream
            .insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_bytes(b"default-src 'self'; frame-ancestors *; x=\x80").unwrap());
        let filtered = client_response_headers(&upstream, 5173, "tkt-1");
        assert!(filtered.get(header::LOCATION).is_none());
        assert!(filtered.get(header::SET_COOKIE).is_none());
        assert!(filtered.get(header::CONTENT_SECURITY_POLICY).is_none());
        assert_eq!(filtered[header::CACHE_CONTROL], "no-store");
        assert_eq!(filtered[header::REFERRER_POLICY], "no-referrer");
        assert_eq!(filtered[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    }
}

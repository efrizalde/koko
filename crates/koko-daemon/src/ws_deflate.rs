//! permessage-deflate (RFC 7692) for the client RPC socket (`/ws`).
//!
//! Neither tungstenite nor axum's WebSocket on top of it can negotiate the extension, so this layer
//! sits between the upgraded connection and tungstenite. It inflates the compressed messages a peer
//! sends into plain frames before tungstenite reads them, and deflates the data frames tungstenite
//! writes. tungstenite never sees RSV1 and keeps doing framing, limits, pings and close.
//!
//! It is negotiated only when the client offers it, so OkHttp (Android) and Bun get compressed
//! frames while SocketRocket (iOS), the Rust client and machine peers keep plain frames. Loopback
//! clients are skipped: compressing for the desktop on the same machine only costs CPU. The relay
//! and the preview proxies pass frames through and never use this.
//!
//! The server keeps its compression context across messages (a stream of event notifications
//! compresses about 6x with it, under 2x without). That holds about 310 KiB per compressed
//! connection, plus a 42 KiB inflater once the client sends a compressed message; only remote
//! clients that offer the extension pay it.
//!
//! `KOKO_WS_DEFLATE`: `0` (or `off`) turns it off, `all` includes loopback clients, anything
//! else is the default.

use std::io;
use std::pin::Pin;
use std::sync::OnceLock;
use std::task::{Context, Poll, ready};

use axum::body::Body;
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Version, header};
use axum::response::Response;
use bytes::{Buf, BytesMut};
use flate2::{Compress, Compression, Decompress, FlushCompress, FlushDecompress, Status};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

/// Messages shorter than this are sent as they are: a request id or a short notification saves
/// little and still pays for a compressor pass.
pub const MIN_COMPRESS_BYTES: usize = 256;
/// Level 3. On 400 real transcript events (585 KB) it reached 5.2x at 11 ms of CPU per MB; level 6
/// reached 5.4x at 18 ms/MB and level 1 3.7x at 7 ms/MB (release build, fedora; `measure_transcript_page`).
const LEVEL: u32 = 3;
/// The largest message this layer inflates or buffers, tungstenite's own default `max_message_size`.
const MAX_MESSAGE: usize = 64 << 20;
/// Deflated output waiting for the socket before `poll_write` stops taking more.
const HIGH_WATER: usize = 256 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Policy {
    Off,
    /// Every client that offers it, except loopback ones.
    Remote,
    /// Loopback clients too (debugging and measurement).
    All,
}

pub fn policy() -> Policy {
    static POLICY: OnceLock<Policy> = OnceLock::new();
    *POLICY.get_or_init(|| parse_policy(std::env::var("KOKO_WS_DEFLATE").ok().as_deref()))
}

fn parse_policy(value: Option<&str>) -> Policy {
    match value.map(|v| v.trim().to_ascii_lowercase()).as_deref() {
        Some("0" | "off" | "false" | "no") => Policy::Off,
        Some("all") => Policy::All,
        _ => Policy::Remote,
    }
}

/// What both sides agreed on. The server keeps its compression context across messages unless the
/// client asked it not to; the client may do either, which a persistent inflater reads both ways.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Agreement {
    pub server_context_takeover: bool,
}

impl Agreement {
    pub fn response_header(self) -> HeaderValue {
        HeaderValue::from_static(if self.server_context_takeover {
            "permessage-deflate"
        } else {
            "permessage-deflate; server_no_context_takeover"
        })
    }
}

/// The first permessage-deflate offer in `Sec-WebSocket-Extensions` that this side can honour.
/// An offer is declined when it has unknown or repeated parameters or limits the server's window
/// below 32 KiB (the deflate backend in use cannot shrink its window); the client then gets plain
/// frames, which RFC 7692 always allows.
pub fn agree(headers: &HeaderMap) -> Option<Agreement> {
    headers
        .get_all(header::SEC_WEBSOCKET_EXTENSIONS)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .find_map(agree_offer)
}

fn agree_offer(offer: &str) -> Option<Agreement> {
    let mut parts = offer.split(';').map(str::trim);
    if !parts.next()?.eq_ignore_ascii_case("permessage-deflate") {
        return None;
    }
    let mut seen: Vec<String> = Vec::new();
    let mut agreement = Agreement { server_context_takeover: true };
    for part in parts {
        let (name, value) = match part.split_once('=') {
            Some((name, value)) => (name.trim().to_ascii_lowercase(), Some(value.trim().trim_matches('"'))),
            None => (part.to_ascii_lowercase(), None),
        };
        if seen.contains(&name) {
            return None;
        }
        let bits = |value: Option<&str>| value.and_then(|v| v.parse::<u8>().ok()).filter(|bits| (8..=15).contains(bits));
        match (name.as_str(), value) {
            ("server_no_context_takeover", None) => agreement.server_context_takeover = false,
            ("client_no_context_takeover", None) => {}
            // A hint about the client's own window, or permission to limit it: an inflater with the
            // full window reads every smaller one.
            ("client_max_window_bits", None) => {}
            ("client_max_window_bits", value) => {
                bits(value)?;
            }
            ("server_max_window_bits", value) => {
                if bits(value)? != 15 {
                    return None;
                }
            }
            _ => return None,
        };
        seen.push(name);
    }
    Some(agreement)
}

/// A client upgrade this layer takes over: a plain HTTP/1.1 `GET` with a well-formed WebSocket
/// handshake that offers an extension we accept. Anything else stays with axum, which also answers
/// malformed requests.
pub struct Upgrade {
    on_upgrade: hyper::upgrade::OnUpgrade,
    accept: HeaderValue,
    agreement: Agreement,
}

impl Upgrade {
    pub fn take(parts: &mut Parts, peer: Option<std::net::SocketAddr>) -> Option<Self> {
        let policy = policy();
        let loopback = peer.is_some_and(|peer| peer.ip().is_loopback());
        if policy == Policy::Off || (policy == Policy::Remote && loopback) {
            return None;
        }
        let headers = &parts.headers;
        let has_token = |name, token: &str| {
            headers
                .get_all(name)
                .iter()
                .filter_map(|v| v.to_str().ok())
                .flat_map(|v| v.split(','))
                .any(|v| v.trim().eq_ignore_ascii_case(token))
        };
        if parts.method != Method::GET
            || parts.version != Version::HTTP_11
            || !has_token(header::CONNECTION, "upgrade")
            || !has_token(header::UPGRADE, "websocket")
            || headers.get(header::SEC_WEBSOCKET_VERSION).is_none_or(|v| v != "13")
        {
            return None;
        }
        let key = headers.get(header::SEC_WEBSOCKET_KEY)?;
        let agreement = agree(headers)?;
        let accept = HeaderValue::from_str(&tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes())).ok()?;
        let on_upgrade = parts.extensions.remove::<hyper::upgrade::OnUpgrade>()?;
        Some(Self { on_upgrade, accept, agreement })
    }

    /// Answer 101 and run `callback` on the compressed socket once the connection switches.
    pub fn on_upgrade<F, Fut>(self, callback: F) -> Response
    where
        F: FnOnce(tokio_tungstenite::WebSocketStream<DeflateStream<hyper_util::rt::TokioIo<hyper::upgrade::Upgraded>>>) -> Fut
            + Send
            + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let Self { on_upgrade, accept, agreement } = self;
        tokio::spawn(async move {
            let upgraded = match on_upgrade.await {
                Ok(upgraded) => upgraded,
                Err(e) => {
                    tracing::debug!(%e, "ws upgrade failed");
                    return;
                }
            };
            let io = DeflateStream::new(hyper_util::rt::TokioIo::new(upgraded), Role::Server, agreement);
            let socket =
                tokio_tungstenite::WebSocketStream::from_raw_socket(io, tokio_tungstenite::tungstenite::protocol::Role::Server, None).await;
            callback(socket).await;
        });
        let mut response = Response::new(Body::empty());
        *response.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
        let headers = response.headers_mut();
        headers.insert(header::CONNECTION, HeaderValue::from_static("upgrade"));
        headers.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
        headers.insert(header::SEC_WEBSOCKET_ACCEPT, accept);
        headers.insert(header::SEC_WEBSOCKET_EXTENSIONS, agreement.response_header());
        response
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Server,
    /// Used by the tests to play a compressing client.
    #[cfg_attr(not(test), allow(dead_code))]
    Client,
}

/// The byte stream under tungstenite once deflate is agreed.
pub struct DeflateStream<S> {
    inner: S,
    role: Role,
    agreement: Agreement,
    /// Bytes from the peer not yet framed.
    raw_in: BytesMut,
    /// Plain frames for tungstenite.
    ready_in: BytesMut,
    /// A compressed message whose last fragment has not arrived: its opcode and payload so far.
    inflating: Option<(u8, Vec<u8>)>,
    inflater: Option<Decompress>,
    eof: bool,
    /// Bytes tungstenite wrote, not yet framed.
    raw_out: BytesMut,
    /// Frames for the peer.
    ready_out: BytesMut,
    deflater: Option<Compress>,
    /// tungstenite is in the middle of a fragmented message: its fragments go out unchanged.
    out_fragmented: bool,
}

impl<S> DeflateStream<S> {
    pub fn new(inner: S, role: Role, agreement: Agreement) -> Self {
        Self {
            inner,
            role,
            agreement,
            raw_in: BytesMut::new(),
            ready_in: BytesMut::new(),
            inflating: None,
            inflater: None,
            eof: false,
            raw_out: BytesMut::new(),
            ready_out: BytesMut::new(),
            deflater: None,
            out_fragmented: false,
        }
    }

    /// Frames from the peer, which masks them when we are the server.
    fn process_incoming(&mut self) -> io::Result<()> {
        while let Some(head) = Head::parse(&self.raw_in)? {
            if self.raw_in.len() < head.total() {
                break;
            }
            let frame = self.raw_in.split_to(head.total());
            let data = head.opcode == 1 || head.opcode == 2;
            if data && head.rsv1() {
                if self.inflating.is_some() {
                    return Err(protocol("a compressed message started before the previous one ended"));
                }
                self.inflating = Some((head.opcode, head.payload(&frame)));
            } else if head.opcode == 0 && self.inflating.is_some() {
                if head.rsv != 0 {
                    return Err(protocol("a continuation frame set a reserved bit"));
                }
                let (_, payload) = self.inflating.as_mut().expect("checked above");
                if payload.len() + head.len > MAX_MESSAGE {
                    return Err(protocol("a compressed message is too large"));
                }
                payload.extend_from_slice(&head.payload(&frame));
            } else {
                if data && self.inflating.is_some() {
                    return Err(protocol("a message started before a compressed one ended"));
                }
                // Control frames, plain messages and anything malformed reach tungstenite unchanged.
                self.ready_in.extend_from_slice(&frame);
                continue;
            }
            if head.fin {
                let (opcode, payload) = self.inflating.take().expect("set above");
                let plain = inflate(self.inflater.get_or_insert_with(|| Decompress::new(false)), &payload)?;
                // tungstenite as a server reads only masked frames; a zero key leaves the payload as it is.
                let mask = (self.role == Role::Server).then_some([0; 4]);
                write_head(&mut self.ready_in, opcode, false, mask, plain.len());
                self.ready_in.extend_from_slice(&plain);
            }
        }
        Ok(())
    }

    /// Frames tungstenite wrote, which it masks when we are the client.
    fn process_outgoing(&mut self) -> io::Result<()> {
        while let Some(head) = Head::parse(&self.raw_out)? {
            if self.raw_out.len() < head.total() {
                break;
            }
            let frame = self.raw_out.split_to(head.total());
            let data = head.opcode == 1 || head.opcode == 2;
            if data && head.fin && head.rsv == 0 && !self.out_fragmented && head.len >= MIN_COMPRESS_BYTES {
                let payload = head.payload(&frame);
                let deflater = self.deflater.get_or_insert_with(|| Compress::new(Compression::new(LEVEL), false));
                let mut compressed = deflate(deflater, &payload)?;
                if !self.agreement.server_context_takeover {
                    // The next message starts from nothing, so the 300 KiB compressor is not held between messages.
                    self.deflater = None;
                }
                write_head(&mut self.ready_out, head.opcode, true, head.mask, compressed.len());
                if let Some(mask) = head.mask {
                    apply_mask(&mut compressed, mask);
                }
                self.ready_out.extend_from_slice(&compressed);
            } else {
                if data {
                    self.out_fragmented = !head.fin;
                } else if head.opcode == 0 && head.fin {
                    self.out_fragmented = false;
                }
                self.ready_out.extend_from_slice(&frame);
            }
        }
        Ok(())
    }
}

impl<S: AsyncWrite + Unpin> DeflateStream<S> {
    fn poll_drain(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        while !self.ready_out.is_empty() {
            let written = ready!(Pin::new(&mut self.inner).poll_write(cx, &self.ready_out))?;
            if written == 0 {
                return Poll::Ready(Err(io::ErrorKind::WriteZero.into()));
            }
            self.ready_out.advance(written);
        }
        Poll::Ready(Ok(()))
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for DeflateStream<S> {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        loop {
            if !this.ready_in.is_empty() {
                let n = this.ready_in.len().min(buf.remaining());
                buf.put_slice(&this.ready_in[..n]);
                this.ready_in.advance(n);
                return Poll::Ready(Ok(()));
            }
            if this.eof {
                // A truncated frame goes to tungstenite, which reports the connection as reset.
                if this.raw_in.is_empty() {
                    return Poll::Ready(Ok(()));
                }
                let rest = this.raw_in.split();
                this.ready_in.extend_from_slice(&rest);
                continue;
            }
            if this.raw_in.capacity() - this.raw_in.len() < 8 * 1024 {
                this.raw_in.reserve(32 * 1024);
            }
            let read = ready!(tokio_util::io::poll_read_buf(Pin::new(&mut this.inner), cx, &mut this.raw_in))?;
            if read == 0 {
                this.eof = true;
            } else {
                this.process_incoming()?;
            }
        }
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for DeflateStream<S> {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        if this.ready_out.len() >= HIGH_WATER {
            ready!(this.poll_drain(cx))?;
        }
        this.raw_out.extend_from_slice(buf);
        this.process_outgoing()?;
        // Start sending now; whatever the socket does not take goes on the next write or flush.
        if let Poll::Ready(Err(e)) = this.poll_drain(cx) {
            return Poll::Ready(Err(e));
        }
        Poll::Ready(Ok(buf.len()))
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        ready!(this.poll_drain(cx))?;
        Pin::new(&mut this.inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        ready!(this.poll_drain(cx))?;
        Pin::new(&mut this.inner).poll_shutdown(cx)
    }
}

fn protocol(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

/// A WebSocket frame header (RFC 6455 §5.2).
#[derive(Debug)]
struct Head {
    fin: bool,
    /// RSV1..3 as the low three bits, RSV1 highest.
    rsv: u8,
    opcode: u8,
    mask: Option<[u8; 4]>,
    header_len: usize,
    len: usize,
}

impl Head {
    fn parse(buf: &[u8]) -> io::Result<Option<Head>> {
        if buf.len() < 2 {
            return Ok(None);
        }
        let masked = buf[1] & 0x80 != 0;
        let (len, mut header_len) = match buf[1] & 0x7f {
            126 if buf.len() < 4 => return Ok(None),
            126 => (u16::from_be_bytes([buf[2], buf[3]]) as u64, 4),
            127 if buf.len() < 10 => return Ok(None),
            127 => (u64::from_be_bytes(buf[2..10].try_into().expect("8 bytes")), 10),
            len => (len as u64, 2),
        };
        if len > MAX_MESSAGE as u64 {
            return Err(protocol("a frame is too large"));
        }
        let mask = if masked {
            if buf.len() < header_len + 4 {
                return Ok(None);
            }
            let key = buf[header_len..header_len + 4].try_into().expect("4 bytes");
            header_len += 4;
            Some(key)
        } else {
            None
        };
        Ok(Some(Head { fin: buf[0] & 0x80 != 0, rsv: (buf[0] >> 4) & 0x07, opcode: buf[0] & 0x0f, mask, header_len, len: len as usize }))
    }

    fn total(&self) -> usize {
        self.header_len + self.len
    }

    fn rsv1(&self) -> bool {
        self.rsv & 0b100 != 0
    }

    fn payload(&self, frame: &[u8]) -> Vec<u8> {
        let mut payload = frame[self.header_len..self.total()].to_vec();
        if let Some(mask) = self.mask {
            apply_mask(&mut payload, mask);
        }
        payload
    }
}

/// A final frame's header.
fn write_head(out: &mut BytesMut, opcode: u8, rsv1: bool, mask: Option<[u8; 4]>, len: usize) {
    out.extend_from_slice(&[0x80 | if rsv1 { 0x40 } else { 0 } | opcode]);
    let mask_bit = if mask.is_some() { 0x80 } else { 0 };
    match len {
        0..=125 => out.extend_from_slice(&[mask_bit | len as u8]),
        126..=0xffff => {
            out.extend_from_slice(&[mask_bit | 126]);
            out.extend_from_slice(&(len as u16).to_be_bytes());
        }
        _ => {
            out.extend_from_slice(&[mask_bit | 127]);
            out.extend_from_slice(&(len as u64).to_be_bytes());
        }
    }
    if let Some(mask) = mask {
        out.extend_from_slice(&mask);
    }
}

fn apply_mask(data: &mut [u8], mask: [u8; 4]) {
    for (i, byte) in data.iter_mut().enumerate() {
        *byte ^= mask[i & 3];
    }
}

/// Deflate one message with a sync flush and drop the trailing empty block (RFC 7692 §7.2.1).
fn deflate(compressor: &mut Compress, data: &[u8]) -> io::Result<Vec<u8>> {
    let start = compressor.total_in();
    let mut out = Vec::with_capacity(data.len() / 3 + 64);
    loop {
        let consumed = (compressor.total_in() - start) as usize;
        compressor.compress_vec(&data[consumed..], &mut out, FlushCompress::Sync).map_err(io::Error::other)?;
        let consumed = (compressor.total_in() - start) as usize;
        // Done once all input is in and the flush left room: a full buffer may hold more output.
        if consumed == data.len() && out.len() < out.capacity() {
            break;
        }
        out.reserve(out.capacity().max(1024));
    }
    if !out.ends_with(&[0, 0, 0xff, 0xff]) {
        return Err(io::Error::other("deflate did not end with a sync flush"));
    }
    out.truncate(out.len() - 4);
    Ok(out)
}

/// Inflate one message (RFC 7692 §7.2.2), bounded by `MAX_MESSAGE`.
fn inflate(decompressor: &mut Decompress, data: &[u8]) -> io::Result<Vec<u8>> {
    let mut input = Vec::with_capacity(data.len() + 4);
    input.extend_from_slice(data);
    input.extend_from_slice(&[0, 0, 0xff, 0xff]);
    let start = decompressor.total_in();
    let mut out = Vec::with_capacity((data.len() * 4).clamp(1024, MAX_MESSAGE));
    loop {
        let consumed = (decompressor.total_in() - start) as usize;
        let produced = out.len();
        let status = decompressor
            .decompress_vec(&input[consumed..], &mut out, FlushDecompress::Sync)
            .map_err(|_| protocol("a compressed message is not valid deflate data"))?;
        let consumed_now = (decompressor.total_in() - start) as usize;
        if status == Status::StreamEnd {
            // A final block (BFINAL) ends the stream; the next message starts a new one.
            decompressor.reset(false);
            break;
        }
        if consumed_now == input.len() && out.len() < out.capacity() {
            break;
        }
        if out.len() == out.capacity() {
            if out.len() >= MAX_MESSAGE {
                return Err(protocol("a compressed message inflates past the size limit"));
            }
            out.reserve(out.len().min(MAX_MESSAGE - out.len()).max(1024));
        } else if consumed_now == consumed && out.len() == produced {
            return Err(protocol("a compressed message is not valid deflate data"));
        }
    }
    if out.len() > MAX_MESSAGE {
        return Err(protocol("a compressed message inflates past the size limit"));
    }
    Ok(out)
}

#[cfg(test)]
#[path = "ws_deflate_tests.rs"]
mod tests;

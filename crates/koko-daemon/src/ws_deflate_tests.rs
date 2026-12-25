use super::*;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use futures::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::Role as WsRole;

fn offer(value: &str) -> Option<Agreement> {
    let mut headers = HeaderMap::new();
    headers.insert(header::SEC_WEBSOCKET_EXTENSIONS, HeaderValue::from_str(value).unwrap());
    agree(&headers)
}

#[test]
fn accepts_the_offers_real_clients_send() {
    let takeover = Some(Agreement { server_context_takeover: true });
    // OkHttp (React Native on Android).
    assert_eq!(offer("permessage-deflate"), takeover);
    // Bun, Chrome, Safari and Firefox.
    assert_eq!(offer("permessage-deflate; client_max_window_bits"), takeover);
    assert_eq!(offer("permessage-deflate; client_max_window_bits=12; server_max_window_bits=15"), takeover);
    assert_eq!(
        offer("permessage-deflate; server_no_context_takeover; client_no_context_takeover"),
        Some(Agreement { server_context_takeover: false })
    );
    assert_eq!(offer("x-webkit-deflate-frame, permessage-deflate; client_max_window_bits=\"10\""), takeover);
}

#[test]
fn declines_offers_it_cannot_honour() {
    assert_eq!(offer("permessage-deflate; server_max_window_bits=10"), None);
    assert_eq!(offer("permessage-deflate; server_max_window_bits"), None);
    assert_eq!(offer("permessage-deflate; client_max_window_bits=7"), None);
    assert_eq!(offer("permessage-deflate; server_no_context_takeover; server_no_context_takeover"), None);
    assert_eq!(offer("permessage-deflate; mystery"), None);
    assert_eq!(offer("x-webkit-deflate-frame"), None);
    assert_eq!(agree(&HeaderMap::new()), None);
    // A declined offer falls through to the client's next one.
    assert_eq!(
        offer("permessage-deflate; server_max_window_bits=10, permessage-deflate"),
        Some(Agreement { server_context_takeover: true })
    );
    assert_eq!(Agreement { server_context_takeover: false }.response_header(), "permessage-deflate; server_no_context_takeover");
}

#[test]
fn kill_switch() {
    assert_eq!(parse_policy(None), Policy::Remote);
    assert_eq!(parse_policy(Some("1")), Policy::Remote);
    assert_eq!(parse_policy(Some("0")), Policy::Off);
    assert_eq!(parse_policy(Some(" OFF ")), Policy::Off);
    assert_eq!(parse_policy(Some("all")), Policy::All);
}

const TAKEOVER: Agreement = Agreement { server_context_takeover: true };

/// Counts the bytes that cross the wire under the deflate layer.
struct Counting<S> {
    inner: S,
    read: Arc<AtomicUsize>,
    written: Arc<AtomicUsize>,
}

impl<S: AsyncRead + Unpin> AsyncRead for Counting<S> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let before = buf.filled().len();
        let result = Pin::new(&mut self.inner).poll_read(cx, buf);
        self.read.fetch_add(buf.filled().len() - before, Ordering::Relaxed);
        result
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Counting<S> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        let result = Pin::new(&mut self.inner).poll_write(cx, buf);
        if let Poll::Ready(Ok(n)) = result {
            self.written.fetch_add(n, Ordering::Relaxed);
        }
        result
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

type Socket = WebSocketStream<DeflateStream<Counting<DuplexStream>>>;

/// A server and a client socket joined by a pipe, both compressing; returns the server's
/// (read, written) wire counters.
async fn pair(agreement: Agreement) -> (Socket, Socket, Arc<AtomicUsize>, Arc<AtomicUsize>) {
    let (a, b) = tokio::io::duplex(1 << 20);
    let (read, written) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let server = Counting { inner: a, read: read.clone(), written: written.clone() };
    let client = Counting { inner: b, read: Arc::default(), written: Arc::default() };
    let server = WebSocketStream::from_raw_socket(DeflateStream::new(server, Role::Server, agreement), WsRole::Server, None).await;
    let client = WebSocketStream::from_raw_socket(DeflateStream::new(client, Role::Client, agreement), WsRole::Client, None).await;
    (server, client, read, written)
}

fn transcript_like(n: usize) -> String {
    (0..n)
        .map(|i| {
            format!(
                r#"{{"jsonrpc":"2.0","method":"event","params":{{"event":{{"seq":{i},"thread_id":"01a24bde-d7a3-7022-ab46-ab49a58abd05","payload":{{"kind":"assistant_text_delta","delta":"Line {i} of the reply, with some words."}}}}}}}}"#
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

async fn text(socket: &mut Socket) -> String {
    match socket.next().await.unwrap().unwrap() {
        Message::Text(text) => text.as_str().to_string(),
        other => panic!("expected text, got {other:?}"),
    }
}

#[tokio::test]
async fn large_and_small_messages_round_trip_both_ways() {
    for agreement in [TAKEOVER, Agreement { server_context_takeover: false }] {
        let (mut server, mut client, read, written) = pair(agreement).await;
        let big = transcript_like(400);
        let small = "{\"id\":1}".to_string();
        for message in [&big, &small, &big, &"é😀".repeat(5000), &String::new()] {
            server.send(Message::Text(message.clone().into())).await.unwrap();
            assert_eq!(&text(&mut client).await, message);
            client.send(Message::Text(message.clone().into())).await.unwrap();
            assert_eq!(&text(&mut server).await, message);
        }
        let binary = vec![7u8; 100_000];
        server.send(Message::Binary(binary.clone().into())).await.unwrap();
        assert_eq!(client.next().await.unwrap().unwrap(), Message::Binary(binary.into()));
        // Pings and close pass through untouched.
        client.send(Message::Ping(b"hi".to_vec().into())).await.unwrap();
        assert_eq!(server.next().await.unwrap().unwrap(), Message::Ping(b"hi".to_vec().into()));
        let plain = 2 * big.len() + "é😀".repeat(5000).len() + 100_000;
        let sent = written.load(Ordering::Relaxed);
        assert!(sent * 5 < plain, "{agreement:?}: {sent} bytes on the wire for {plain} bytes of messages");
        assert!(read.load(Ordering::Relaxed) * 5 < plain);
        client.close(None).await.unwrap();
        assert!(matches!(server.next().await, Some(Ok(Message::Close(_)))));
    }
}

#[tokio::test]
async fn small_messages_go_out_uncompressed() {
    let (a, mut b) = tokio::io::duplex(1 << 16);
    let mut server = WebSocketStream::from_raw_socket(DeflateStream::new(a, Role::Server, TAKEOVER), WsRole::Server, None).await;
    server.send(Message::Text("x".repeat(MIN_COMPRESS_BYTES - 1).into())).await.unwrap();
    let mut head = [0u8; 2];
    b.read_exact(&mut head).await.unwrap();
    assert_eq!(head[0], 0x81, "FIN, no RSV1, text");
    server.send(Message::Text("x".repeat(MIN_COMPRESS_BYTES).into())).await.unwrap();
    let mut rest = vec![0u8; 2 + MIN_COMPRESS_BYTES - 1];
    b.read_exact(&mut rest).await.unwrap();
    b.read_exact(&mut head).await.unwrap();
    assert_eq!(head[0], 0xc1, "FIN, RSV1, text");
}

/// RFC 7692 §7.2.3: frames another implementation produced.
#[tokio::test]
async fn reads_the_rfc_examples() {
    let (a, mut peer) = tokio::io::duplex(1 << 16);
    let mut client = WebSocketStream::from_raw_socket(DeflateStream::new(a, Role::Client, TAKEOVER), WsRole::Client, None).await;
    // §7.2.3.1 "Hello" in one compressed frame, §7.2.3.2 with context takeover, §7.2.3.1 fragmented,
    // §7.2.3.3 in a stored block, §7.2.3.4 in a block with BFINAL set.
    let frames: [&[u8]; 6] = [
        &[0xc1, 0x07, 0xf2, 0x48, 0xcd, 0xc9, 0xc9, 0x07, 0x00],
        &[0xc1, 0x05, 0xf2, 0x00, 0x11, 0x00, 0x00],
        &[0x41, 0x03, 0xf2, 0x48, 0xcd, 0x80, 0x04, 0xc9, 0xc9, 0x07, 0x00],
        &[0xc1, 0x0b, 0x00, 0x05, 0x00, 0xfa, 0xff, 0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x00],
        &[0xc1, 0x08, 0xf3, 0x48, 0xcd, 0xc9, 0xc9, 0x07, 0x00, 0x00],
        // An uncompressed message in between is fine.
        &[0x81, 0x05, b'H', b'e', b'l', b'l', b'o'],
    ];
    for frame in frames {
        peer.write_all(frame).await.unwrap();
        assert_eq!(client.next().await.unwrap().unwrap(), Message::Text("Hello".into()));
    }
}

#[tokio::test]
async fn rejects_broken_compressed_data() {
    let (a, mut peer) = tokio::io::duplex(1 << 16);
    let mut server = WebSocketStream::from_raw_socket(DeflateStream::new(a, Role::Server, TAKEOVER), WsRole::Server, None).await;
    // Masked with a zero key; the payload is not deflate data.
    peer.write_all(&[0xc1, 0x84, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff]).await.unwrap();
    assert!(matches!(server.next().await, Some(Err(_)) | None));
}

/// A client that compresses, over a real socket to the daemon: handshake, then RPC both ways.
#[tokio::test]
async fn a_deflate_client_talks_to_the_daemon() {
    let host = crate::remote_tests::Host::start().await;
    let addr = host.url.trim_start_matches("http://").to_string();
    let mut tcp = tokio::net::TcpStream::connect(&addr).await.unwrap();
    let request = format!(
        "GET /ws HTTP/1.1\r\nHost: {addr}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n\
         Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\n\
         Authorization: Bearer {}\r\n\r\n",
        host.state.bootstrap_token
    );
    tcp.write_all(request.as_bytes()).await.unwrap();
    let mut response = Vec::new();
    while !response.ends_with(b"\r\n\r\n") {
        response.push(tcp.read_u8().await.unwrap());
    }
    let response = String::from_utf8(response).unwrap().to_ascii_lowercase();
    assert!(response.starts_with("http/1.1 101"), "{response}");
    assert!(response.contains("sec-websocket-accept: s3pplmbitxaq9kygzzhzrbk+xoo="), "{response}");
    assert!(response.contains("sec-websocket-extensions: permessage-deflate\r\n"), "{response}");

    let (read, written) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let io = Counting { inner: tcp, read: read.clone(), written: written.clone() };
    let mut socket = WebSocketStream::from_raw_socket(DeflateStream::new(io, Role::Client, TAKEOVER), WsRole::Client, None).await;
    // A request large enough to be compressed on the way in.
    let padding = "p".repeat(4096);
    let request = format!(r#"{{"jsonrpc":"2.0","id":1,"method":"daemon.info","params":{{}},"padding":"{padding}"}}"#);
    socket.send(Message::Text(request.into())).await.unwrap();
    let reply = loop {
        let Message::Text(text) = socket.next().await.unwrap().unwrap() else { continue };
        let frame: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
        if frame["id"] == 1 {
            break frame;
        }
    };
    assert!(reply["result"]["version"].is_string(), "{reply}");
    assert!(written.load(Ordering::Relaxed) < 1024, "the padded request was compressed");
}

/// The Rust client and other clients that do not offer the extension get plain frames.
#[tokio::test]
async fn a_plain_client_gets_no_extension() {
    let host = crate::remote_tests::Host::start().await;
    let mut request = format!("{}/ws", host.url.replace("http:", "ws:")).into_client_request().unwrap();
    request.headers_mut().insert(
        koko_protocol::AUTH_HEADER,
        tokio_tungstenite::tungstenite::http::HeaderValue::from_str(&format!("Bearer {}", host.state.bootstrap_token)).unwrap(),
    );
    let (mut socket, response) = tokio_tungstenite::connect_async(request).await.unwrap();
    assert!(response.headers().get(header::SEC_WEBSOCKET_EXTENSIONS).is_none());
    socket.send(Message::Text(r#"{"jsonrpc":"2.0","id":1,"method":"daemon.info","params":{}}"#.into())).await.unwrap();
    assert!(matches!(socket.next().await, Some(Ok(Message::Text(_)))));
    // And the Rust client still works end to end.
    let client = host.client().await;
    client.call::<koko_protocol::methods::DaemonInfoMethod>(koko_protocol::methods::Empty {}).await.unwrap();
}

/// Bytes on the wire for a transcript page, and the CPU it costs. A measurement, not a check:
/// `cargo test -p koko-daemon ws_deflate::tests::measure -- --ignored --nocapture`.
#[test]
#[ignore]
fn measure_transcript_page() {
    use koko_protocol::*;
    let sources = [include_str!("ws.rs"), include_str!("ws_lanes.rs"), include_str!("rpc.rs"), include_str!("../../../README.md")];
    let lines: Vec<&str> = sources.iter().flat_map(|s| s.lines()).collect();
    let thread_id = uuid::Uuid::now_v7();
    let turn_id = Some(uuid::Uuid::now_v7());
    // 400 events: replies, tool outputs (file reads) and streamed deltas, as a first page carries them.
    let events: Vec<ThreadEvent> = (0..400)
        .map(|i| {
            let chunk = |n: usize| lines.iter().cycle().skip(i * 7).take(n).copied().collect::<Vec<_>>().join("\n");
            let payload = match i % 4 {
                0 => EventPayload::AssistantMessageCompleted {
                    message_id: uuid::Uuid::now_v7(),
                    origin: Default::default(),
                    text: chunk(4),
                    thinking: None,
                },
                1 => EventPayload::ToolCallCompleted {
                    tool_call_id: format!("toolu_{i:024}"),
                    output: serde_json::json!({ "content": chunk(12) }),
                    output_omitted: false,
                    stream_recoverable: false,
                    is_error: false,
                    result_unknown: false,
                },
                _ => EventPayload::AssistantTextDelta { message_id: uuid::Uuid::now_v7(), origin: Default::default(), delta: chunk(1) },
            };
            ThreadEvent { seq: i as i64 + 1, thread_id, turn_id, at: chrono::Utc::now(), payload }
        })
        .collect();
    let page = serde_json::to_vec(&serde_json::json!({ "jsonrpc": "2.0", "id": 1, "result": { "events": events } })).unwrap();
    let notifications: Vec<Vec<u8>> = events
        .iter()
        .map(|event| serde_json::to_vec(&serde_json::json!({ "jsonrpc": "2.0", "method": "event", "params": { "event": event } })).unwrap())
        .collect();
    let streamed: usize = notifications.iter().map(Vec::len).sum();
    println!("page: {} bytes as one response; {streamed} bytes as {} notifications", page.len(), notifications.len());
    for level in [1, 3, 6] {
        let started = std::time::Instant::now();
        let mut compressor = Compress::new(Compression::new(level), false);
        let one = deflate(&mut compressor, &page).unwrap().len();
        let elapsed = started.elapsed();
        let mut takeover = Compress::new(Compression::new(level), false);
        let with_context: usize = notifications.iter().map(|n| deflate(&mut takeover, n).unwrap().len()).sum();
        let without_context: usize =
            notifications.iter().map(|n| deflate(&mut Compress::new(Compression::new(level), false), n).unwrap().len()).sum();
        let mb = page.len() as f64 / 1e6;
        println!(
            "level {level}: page {one} bytes ({:.1}x), {:.1} ms/MB; notifications {with_context} with context takeover, {without_context} without",
            page.len() as f64 / one as f64,
            elapsed.as_secs_f64() * 1e3 / mb
        );
    }
    let mut compressor = Compress::new(Compression::new(LEVEL), false);
    let compressed = deflate(&mut compressor, &page).unwrap();
    let started = std::time::Instant::now();
    let plain = inflate(&mut Decompress::new(false), &compressed).unwrap();
    println!("inflate: {:.1} ms/MB", started.elapsed().as_secs_f64() * 1e3 / (plain.len() as f64 / 1e6));
    assert_eq!(plain, page);
}

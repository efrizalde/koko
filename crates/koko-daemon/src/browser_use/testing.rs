//! A tiny page server for tests.

use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Serve what `page(path, request)` answers on this computer. `None` is a 404. An answer starting with
/// `HTTP/1.1` is sent as it is.
pub(super) async fn serve(page: impl Fn(&str, &str) -> Option<String> + Send + Sync + 'static) -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let page = std::sync::Arc::new(page);
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let page = page.clone();
            tokio::spawn(async move {
                let mut buffer = Vec::new();
                while !buffer.windows(4).any(|window| window == b"\r\n\r\n") {
                    if stream.read_buf(&mut buffer).await.unwrap_or(0) == 0 {
                        return;
                    }
                }
                let request = String::from_utf8_lossy(&buffer).into_owned();
                let path = request.split(' ').nth(1).unwrap_or("/").to_owned();
                let answer = match page(&path, &request) {
                    Some(raw) if raw.starts_with("HTTP/1.1") => raw,
                    Some(body) => format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    ),
                    None => "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into(),
                };
                let _ = stream.write_all(answer.as_bytes()).await;
            });
        }
    });
    port
}

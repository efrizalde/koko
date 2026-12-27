//! The HTTP side of the chat-app connections: one client, rate limits and plain-words
//! errors. Every call is outbound HTTPS to the platform's own API.

use std::time::Duration;

use reqwest::{RequestBuilder, Response, StatusCode};
use serde_json::Value;

use super::{ChannelError, ChannelResult};

/// Longest wait for one ordinary call.
pub(crate) const CALL_TIMEOUT: Duration = Duration::from_secs(30);
/// Retries after a 429 before giving up on a call.
const RATE_LIMIT_RETRIES: u32 = 3;
/// Longest wait a 429 may ask for before the call gives up instead.
const MAX_RETRY_AFTER: Duration = Duration::from_secs(60);

pub(crate) fn client() -> ChannelResult<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .user_agent(concat!("Koko/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|error| ChannelError::transient(format!("Could not start the connection: {error}")))
}

/// How long a 429 asks to wait: the `Retry-After` header, else a `retry_after` in the body
/// (Discord puts seconds at the top level, Telegram under `parameters`).
pub(crate) fn retry_after(headers: &reqwest::header::HeaderMap, body: Option<&Value>) -> Duration {
    let header =
        headers.get(reqwest::header::RETRY_AFTER).and_then(|value| value.to_str().ok()).and_then(|value| value.trim().parse::<f64>().ok());
    let body = body.and_then(|body| {
        body.get("retry_after").and_then(Value::as_f64).or_else(|| body.pointer("/parameters/retry_after").and_then(Value::as_f64))
    });
    let seconds = header.or(body).unwrap_or(1.0).clamp(0.0, 3600.0);
    Duration::from_secs_f64(seconds)
}

/// Turn a transport failure into plain words.
pub(crate) fn network_error(app: &str, error: &reqwest::Error) -> ChannelError {
    if error.is_timeout() {
        ChannelError::transient(format!("{app} did not answer in time."))
    } else if error.is_connect() {
        ChannelError::transient(format!("Could not reach {app}. Check the internet connection."))
    } else {
        ChannelError::transient(format!("The connection to {app} failed."))
    }
}

/// Send a request, waiting out 429s, and return the response with its JSON body.
/// `build` makes a fresh request for each try.
pub(crate) async fn send_json(app: &str, build: impl Fn() -> RequestBuilder) -> ChannelResult<(StatusCode, Value)> {
    send_json_within(app, CALL_TIMEOUT, build).await
}

/// [`send_json`] with its own time limit, for long polls.
pub(crate) async fn send_json_within(
    app: &str,
    timeout: Duration,
    build: impl Fn() -> RequestBuilder,
) -> ChannelResult<(StatusCode, Value)> {
    let mut tries = 0;
    loop {
        let response: Response = build().timeout(timeout).send().await.map_err(|error| network_error(app, &error))?;
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = response.bytes().await.map_err(|error| network_error(app, &error))?;
        let body: Value = if bytes.is_empty() { Value::Null } else { serde_json::from_slice(&bytes).unwrap_or(Value::Null) };
        if status == StatusCode::TOO_MANY_REQUESTS {
            let wait = retry_after(&headers, Some(&body));
            if tries >= RATE_LIMIT_RETRIES || wait > MAX_RETRY_AFTER {
                return Err(ChannelError::transient(format!("{app} is limiting how fast the bot can send. Try again in a minute.")));
            }
            tries += 1;
            tokio::time::sleep(wait).await;
            continue;
        }
        return Ok((status, body));
    }
}

/// Download at most `max_bytes`, refusing anything larger.
pub(crate) async fn download(app: &str, request: RequestBuilder, max_bytes: usize) -> ChannelResult<Vec<u8>> {
    let response = request.timeout(Duration::from_secs(60)).send().await.map_err(|error| network_error(app, &error))?;
    if !response.status().is_success() {
        return Err(ChannelError::transient(format!("{app} did not hand over the file.")));
    }
    if response.content_length().is_some_and(|length| length as usize > max_bytes) {
        return Err(ChannelError::transient("The file is too large to pass on.".to_owned()));
    }
    let bytes = response.bytes().await.map_err(|error| network_error(app, &error))?;
    if bytes.len() > max_bytes {
        return Err(ChannelError::transient("The file is too large to pass on.".to_owned()));
    }
    Ok(bytes.to_vec())
}

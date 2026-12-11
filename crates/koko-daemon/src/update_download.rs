//! Streaming, resumable downloads for update artifacts.
//!
//! An interrupted download (network drop, sleep, app quit, daemon restart) resumes
//! from the partial file on disk with an HTTP Range request instead of starting
//! over. The partial is keyed to one release and platform entry by its file name
//! and a sidecar record of the URL and validators it came from: a feed change, a
//! changed ETag, or a partial longer than the artifact discards it and starts
//! fresh, so two versions are never spliced. Bytes stream to disk chunk by chunk,
//! so memory use stays bounded whatever the update size. A stalled transfer (no
//! bytes for the idle bound) aborts and retries under caps: limited consecutive
//! zero-progress retries, a total attempt cap, and an overall time bound. The
//! completed file is handed back unverified; callers run the same signature
//! verification as before and discard the file when it fails, so a corrupt
//! partial never installs.
use anyhow::{Context, Result, anyhow};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;

/// Retry and stall bounds for one download. The partial survives a failed
/// download, so exhausting the caps is not fatal: the next update attempt
/// resumes where this one stopped.
#[derive(Debug, Clone)]
pub struct DownloadPolicy {
    /// No bytes for this long aborts the attempt as stalled.
    pub idle: Duration,
    /// Consecutive attempts that make no progress before giving up.
    pub zero_progress_retries: u32,
    /// Total attempts, progressing or not.
    pub max_attempts: u32,
    /// Wall-clock bound for the whole download, retries included.
    pub overall: Duration,
    /// First retry delay; doubles per attempt, capped at 30 seconds.
    pub backoff: Duration,
}

impl Default for DownloadPolicy {
    fn default() -> Self {
        Self {
            idle: Duration::from_secs(30),
            zero_progress_retries: 3,
            max_attempts: 8,
            overall: Duration::from_secs(45 * 60),
            backoff: Duration::from_secs(2),
        }
    }
}

/// What a partial file is a prefix of. Written beside it before body bytes land,
/// so a restart can tell whether the partial still matches the feed.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct PartialMeta {
    url: String,
    etag: Option<String>,
    last_modified: Option<String>,
    total: Option<u64>,
}

/// A client for artifact downloads: no whole-request timeout (a large update on
/// a slow link legitimately takes longer than a feed read), bounded connects.
/// The idle bound in [`DownloadPolicy`] is what catches a stalled transfer.
pub fn download_client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .user_agent(format!("kokod/{}", crate::self_update::CURRENT_VERSION))
        .connect_timeout(Duration::from_secs(15))
        .build()?)
}

/// Download `url` to `dir/file_name`, resuming `dir/file_name.part` when one is
/// keyed to this URL. `family` names the artifact line (`daemon`, `app`):
/// partials of the same family under another name are an older release's and
/// are discarded. `progress` receives (bytes on disk, total when known) and is
/// called at resume start too, so reporting stays truthful across resumes.
pub async fn download(
    client: &reqwest::Client,
    url: &str,
    dir: &Path,
    family: &str,
    file_name: &str,
    policy: &DownloadPolicy,
    progress: &mut (dyn FnMut(u64, Option<u64>) + Send),
) -> Result<PathBuf> {
    tokio::fs::create_dir_all(dir).await.with_context(|| format!("create {}", dir.display()))?;
    prune_stale_partials(dir, family, file_name).await;
    let partial = dir.join(format!("{file_name}.part"));
    let sidecar = dir.join(format!("{file_name}.part.json"));
    let mut meta = read_meta(&sidecar).await;
    if meta.as_ref().is_some_and(|meta| meta.url != url) {
        discard(&partial, &sidecar).await;
        meta = None;
    }
    let mut have = partial_len(&partial).await;
    if have > 0 && meta.is_none() {
        // Bytes we cannot key to a feed are never trusted as a prefix.
        discard(&partial, &sidecar).await;
        have = 0;
    }
    if let Some(total) = meta.as_ref().and_then(|meta| meta.total)
        && have > total
    {
        discard(&partial, &sidecar).await;
        meta = None;
        have = 0;
    }
    progress(have, meta.as_ref().and_then(|meta| meta.total));

    let started = Instant::now();
    let mut attempts = 0u32;
    let mut zero_progress = 0u32;
    let mut last_error = anyhow!("the download did not start");
    loop {
        if attempts >= policy.max_attempts || started.elapsed() >= policy.overall {
            break;
        }
        attempts += 1;
        let attempt_start = have;
        match attempt(client, url, &partial, &sidecar, &mut meta, &mut have, policy, progress).await {
            Ok(()) => {
                let done = dir.join(file_name);
                let _ = tokio::fs::remove_file(&done).await;
                tokio::fs::rename(&partial, &done).await.with_context(|| format!("finish {}", done.display()))?;
                let _ = tokio::fs::remove_file(&sidecar).await;
                return Ok(done);
            }
            Err(Attempt::Hard(error)) => return Err(error),
            Err(Attempt::Retry(error)) => last_error = error,
        }
        if have == attempt_start {
            zero_progress += 1;
            if zero_progress > policy.zero_progress_retries {
                break;
            }
        } else {
            zero_progress = 0;
        }
        if attempts >= policy.max_attempts || started.elapsed() >= policy.overall {
            break;
        }
        let delay = policy.backoff.saturating_mul(1 << (attempts - 1).min(4)).min(Duration::from_secs(30));
        tokio::time::sleep(delay.min(policy.overall.saturating_sub(started.elapsed()))).await;
    }
    Err(anyhow!(
        "The update download did not finish after {attempts} attempt{}: {last_error:#}. The partial download is kept and the next attempt resumes it.",
        if attempts == 1 { "" } else { "s" }
    ))
}

enum Attempt {
    /// Worth another attempt: stall, dropped connection, retryable status.
    Retry(anyhow::Error),
    /// Retrying cannot help (a 4xx answer, an unwritable disk).
    Hard(anyhow::Error),
}

/// One transfer attempt. On `Ok` the partial holds the whole artifact.
#[allow(clippy::too_many_arguments)]
async fn attempt(
    client: &reqwest::Client,
    url: &str,
    partial: &Path,
    sidecar: &Path,
    meta: &mut Option<PartialMeta>,
    have: &mut u64,
    policy: &DownloadPolicy,
    progress: &mut (dyn FnMut(u64, Option<u64>) + Send),
) -> std::result::Result<(), Attempt> {
    let mut request = client.get(url);
    if *have > 0 {
        request = request.header(reqwest::header::RANGE, format!("bytes={have}-"));
        if let Some(validator) = meta.as_ref().and_then(|meta| meta.etag.clone().or_else(|| meta.last_modified.clone())) {
            request = request.header(reqwest::header::IF_RANGE, validator);
        }
    }
    let mut response = match tokio::time::timeout(policy.idle, request.send()).await {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => return Err(Attempt::Retry(anyhow!("{error}"))),
        Err(_) => return Err(Attempt::Retry(anyhow!("the server did not answer within {} seconds", policy.idle.as_secs()))),
    };
    let status = response.status();
    let mut total = meta.as_ref().and_then(|meta| meta.total);
    match status {
        reqwest::StatusCode::PARTIAL_CONTENT => {
            let range = response.headers().get(reqwest::header::CONTENT_RANGE).and_then(|value| value.to_str().ok()).map(str::to_string);
            let Some((start, range_total)) = range.as_deref().and_then(parse_content_range) else {
                discard(partial, sidecar).await;
                *meta = None;
                *have = 0;
                return Err(Attempt::Retry(anyhow!("the server sent an unreadable range answer")));
            };
            if start != *have {
                discard(partial, sidecar).await;
                *meta = None;
                *have = 0;
                return Err(Attempt::Retry(anyhow!("the server resumed at the wrong offset")));
            }
            total = range_total.or(total);
        }
        reqwest::StatusCode::OK => {
            // A fresh answer, or the server ignored the range (or the artifact
            // changed under If-Range): these bytes start at zero.
            *have = 0;
            total = response.content_length();
        }
        reqwest::StatusCode::RANGE_NOT_SATISFIABLE => {
            let range = response.headers().get(reqwest::header::CONTENT_RANGE).and_then(|value| value.to_str().ok()).map(str::to_string);
            if let Some(complete) = range.as_deref().and_then(parse_unsatisfiable_total)
                && *have == complete
                && complete > 0
            {
                return Ok(());
            }
            discard(partial, sidecar).await;
            *meta = None;
            *have = 0;
            return Err(Attempt::Retry(anyhow!("the partial download no longer matches the release")));
        }
        reqwest::StatusCode::TOO_MANY_REQUESTS => return Err(Attempt::Retry(anyhow!("the server asked to slow down (429)"))),
        status if status.is_server_error() => return Err(Attempt::Retry(anyhow!("the server answered {status}"))),
        status => return Err(Attempt::Hard(anyhow!("The update download was refused: {status}"))),
    }

    // Key the partial to this answer before any body byte lands.
    let header = |name: reqwest::header::HeaderName| response.headers().get(name).and_then(|value| value.to_str().ok()).map(str::to_string);
    *meta = Some(PartialMeta {
        url: url.to_string(),
        etag: header(reqwest::header::ETAG).or_else(|| meta.as_ref().and_then(|meta| meta.etag.clone())),
        last_modified: header(reqwest::header::LAST_MODIFIED).or_else(|| meta.as_ref().and_then(|meta| meta.last_modified.clone())),
        total,
    });
    write_meta(sidecar, meta.as_ref().unwrap()).await.map_err(Attempt::Hard)?;

    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(*have == 0)
        .append(*have > 0)
        .open(partial)
        .await
        .map_err(|error| Attempt::Hard(anyhow!("write {}: {error}", partial.display())))?;
    let mut writer = tokio::io::BufWriter::new(&mut file);
    loop {
        match tokio::time::timeout(policy.idle, response.chunk()).await {
            Ok(Ok(Some(chunk))) => {
                writer.write_all(&chunk).await.map_err(|error| Attempt::Hard(anyhow!("write {}: {error}", partial.display())))?;
                *have += chunk.len() as u64;
                progress(*have, total);
                if total.is_some_and(|total| *have > total) {
                    drop(writer);
                    discard(partial, sidecar).await;
                    *meta = None;
                    *have = 0;
                    return Err(Attempt::Retry(anyhow!("the download grew past the size the server announced")));
                }
            }
            Ok(Ok(None)) => break,
            Ok(Err(error)) => {
                let _ = writer.flush().await;
                let _ = file.sync_data().await;
                return Err(Attempt::Retry(anyhow!("the connection dropped mid-download: {error}")));
            }
            Err(_) => {
                let _ = writer.flush().await;
                let _ = file.sync_data().await;
                return Err(Attempt::Retry(anyhow!("the download stalled: no bytes for {} seconds", policy.idle.as_secs())));
            }
        }
    }
    writer.flush().await.map_err(|error| Attempt::Hard(anyhow!("write {}: {error}", partial.display())))?;
    file.sync_data().await.map_err(|error| Attempt::Hard(anyhow!("write {}: {error}", partial.display())))?;
    match total {
        Some(total) if *have < total => Err(Attempt::Retry(anyhow!("the connection closed at {have} of {total} bytes"))),
        _ => Ok(()),
    }
}

/// `bytes <start>-<end>/<total|*>` from a 206 answer.
fn parse_content_range(value: &str) -> Option<(u64, Option<u64>)> {
    let rest = value.strip_prefix("bytes ")?;
    let (span, total) = rest.split_once('/')?;
    let (start, _end) = span.split_once('-')?;
    let total = if total == "*" { None } else { Some(total.parse().ok()?) };
    Some((start.parse().ok()?, total))
}

/// `bytes */<total>` from a 416 answer.
fn parse_unsatisfiable_total(value: &str) -> Option<u64> {
    value.strip_prefix("bytes */")?.parse().ok()
}

async fn partial_len(partial: &Path) -> u64 {
    tokio::fs::metadata(partial).await.map(|meta| meta.len()).unwrap_or(0)
}

async fn read_meta(sidecar: &Path) -> Option<PartialMeta> {
    let text = tokio::fs::read_to_string(sidecar).await.ok()?;
    serde_json::from_str(&text).ok()
}

async fn write_meta(sidecar: &Path, meta: &PartialMeta) -> Result<()> {
    let text = serde_json::to_string(meta).expect("serializable partial record");
    tokio::fs::write(sidecar, text).await.with_context(|| format!("write {}", sidecar.display()))
}

async fn discard(partial: &Path, sidecar: &Path) {
    let _ = tokio::fs::remove_file(partial).await;
    let _ = tokio::fs::remove_file(sidecar).await;
}

/// Partials of this family under another name belong to a release the feed no
/// longer offers; keeping them would only waste disk.
async fn prune_stale_partials(dir: &Path, family: &str, file_name: &str) {
    let Ok(mut entries) = tokio::fs::read_dir(dir).await else { return };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name().to_string_lossy().to_string();
        let stale = (name.ends_with(".part") || name.ends_with(".part.json"))
            && name.starts_with(&format!("{family}-"))
            && !name.starts_with(&format!("{file_name}.part"));
        if stale {
            let _ = tokio::fs::remove_file(entry.path()).await;
        }
    }
}

/// Whether a completed download already sits in `dir` under `file_name` (an
/// earlier attempt finished downloading but not installing). Callers verify it
/// exactly like a fresh download and discard it when verification fails.
pub fn completed(dir: &Path, file_name: &str) -> Option<PathBuf> {
    let path = dir.join(file_name);
    path.is_file().then_some(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::State;
    use axum::http::{HeaderMap, StatusCode, header};
    use axum::response::Response;
    use axum::routing::get;
    use axum::{Router, body::Body};
    use futures::StreamExt as _;
    use std::sync::{Arc, Mutex};

    const PAYLOAD: &[u8] =
        b"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

    #[derive(Clone, Default)]
    struct Seen {
        ranges: Arc<Mutex<Vec<Option<String>>>>,
        if_ranges: Arc<Mutex<Vec<Option<String>>>>,
    }

    fn test_policy() -> DownloadPolicy {
        DownloadPolicy {
            idle: Duration::from_millis(300),
            zero_progress_retries: 2,
            max_attempts: 6,
            overall: Duration::from_secs(20),
            backoff: Duration::from_millis(10),
        }
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("koko-download-{name}-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    async fn serve(app: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        base
    }

    fn record(seen: &Seen, headers: &HeaderMap) {
        seen.ranges.lock().unwrap().push(headers.get(header::RANGE).and_then(|value| value.to_str().ok()).map(str::to_string));
        seen.if_ranges.lock().unwrap().push(headers.get(header::IF_RANGE).and_then(|value| value.to_str().ok()).map(str::to_string));
    }

    /// A range-capable artifact server with a fixed ETag.
    fn range_server(seen: Seen) -> Router {
        Router::new()
            .route(
                "/artifact",
                get(move |State(seen): State<Seen>, headers: HeaderMap| async move {
                    record(&seen, &headers);
                    let range = headers
                        .get(header::RANGE)
                        .and_then(|value| value.to_str().ok())
                        .and_then(|value| value.strip_prefix("bytes="))
                        .and_then(|value| value.strip_suffix('-'))
                        .and_then(|value| value.parse::<usize>().ok());
                    let if_range = headers.get(header::IF_RANGE).and_then(|value| value.to_str().ok()).map(str::to_string);
                    let total = PAYLOAD.len();
                    let mut builder = Response::builder().header(header::ETAG, "\"v1\"");
                    if let Some(start) = range.filter(|_| if_range.as_deref().is_none_or(|tag| tag == "\"v1\"")) {
                        if start >= total {
                            return builder
                                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                                .header(header::CONTENT_RANGE, format!("bytes */{total}"))
                                .body(Body::empty())
                                .unwrap();
                        }
                        builder = builder
                            .status(StatusCode::PARTIAL_CONTENT)
                            .header(header::CONTENT_RANGE, format!("bytes {start}-{}/{total}", total - 1))
                            .header(header::CONTENT_LENGTH, total - start);
                        let body = &PAYLOAD[start..];
                        return builder.body(Body::from(axum::body::Bytes::copy_from_slice(body))).unwrap();
                    }
                    builder = builder.header(header::CONTENT_LENGTH, total);
                    builder.body(Body::from(axum::body::Bytes::copy_from_slice(PAYLOAD))).unwrap()
                }),
            )
            .with_state(seen)
    }

    fn seed_partial(dir: &Path, file_name: &str, url: &str, bytes: &[u8], etag: Option<&str>) {
        std::fs::write(dir.join(format!("{file_name}.part")), bytes).unwrap();
        let meta = PartialMeta { url: url.into(), etag: etag.map(str::to_string), last_modified: None, total: Some(PAYLOAD.len() as u64) };
        std::fs::write(dir.join(format!("{file_name}.part.json")), serde_json::to_string(&meta).unwrap()).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_partial_resumes_with_a_range_request() {
        let seen = Seen::default();
        let base = serve(range_server(seen.clone())).await;
        let url = format!("{base}/artifact");
        let dir = scratch("resume");
        let cut = 40;
        seed_partial(&dir, "daemon-1.0.0-koko.tar.xz", &url, &PAYLOAD[..cut], Some("\"v1\""));
        let mut percents = Vec::new();
        let done =
            download(&download_client().unwrap(), &url, &dir, "daemon", "daemon-1.0.0-koko.tar.xz", &test_policy(), &mut |have, total| {
                percents.push((have, total));
            })
            .await
            .unwrap();
        assert_eq!(std::fs::read(&done).unwrap(), PAYLOAD);
        assert_eq!(seen.ranges.lock().unwrap().as_slice(), [Some(format!("bytes={cut}-"))], "one resume request, from the partial's end");
        assert_eq!(seen.if_ranges.lock().unwrap().as_slice(), [Some("\"v1\"".to_string())]);
        assert_eq!(percents.first(), Some(&(cut as u64, Some(PAYLOAD.len() as u64))), "progress starts at the resumed byte count");
        assert_eq!(percents.last(), Some(&(PAYLOAD.len() as u64, Some(PAYLOAD.len() as u64))));
        assert!(!dir.join("daemon-1.0.0-koko.tar.xz.part").exists(), "the partial is renamed away on completion");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_interrupted_download_resumes_on_the_next_attempt() {
        // A raw server: the first connection drops after 50 of 124 bytes and the
        // policy allows no retry, standing in for the daemon dying. The second
        // download call (a fresh process) resumes at 50 over a range request.
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let ranges = Arc::new(Mutex::new(Vec::new()));
        let seen_ranges = ranges.clone();
        tokio::spawn(async move {
            let mut first = true;
            loop {
                let Ok((mut socket, _)) = listener.accept().await else { return };
                let mut request = Vec::new();
                let mut buffer = [0u8; 1024];
                loop {
                    match socket.read(&mut buffer).await {
                        Ok(0) | Err(_) => break,
                        Ok(read) => {
                            request.extend_from_slice(&buffer[..read]);
                            if request.windows(4).any(|window| window == b"\r\n\r\n") {
                                break;
                            }
                        }
                    }
                }
                let text = String::from_utf8_lossy(&request).to_string();
                let range = text.lines().find_map(|line| {
                    line.to_ascii_lowercase().strip_prefix("range: bytes=").map(|value| value.trim().trim_end_matches('-').to_string())
                });
                seen_ranges.lock().unwrap().push(range.clone());
                if first {
                    first = false;
                    let head = format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\netag: \"v1\"\r\nconnection: close\r\n\r\n", PAYLOAD.len());
                    let _ = socket.write_all(head.as_bytes()).await;
                    let _ = socket.write_all(&PAYLOAD[..50]).await;
                    let _ = socket.shutdown().await;
                } else {
                    let start: usize = range.and_then(|value| value.parse().ok()).unwrap_or(0);
                    let head = format!(
                        "HTTP/1.1 206 Partial Content\r\ncontent-length: {}\r\ncontent-range: bytes {start}-{}/{}\r\netag: \"v1\"\r\nconnection: close\r\n\r\n",
                        PAYLOAD.len() - start,
                        PAYLOAD.len() - 1,
                        PAYLOAD.len()
                    );
                    let _ = socket.write_all(head.as_bytes()).await;
                    let _ = socket.write_all(&PAYLOAD[start..]).await;
                    let _ = socket.shutdown().await;
                }
            }
        });
        let url = format!("{base}/artifact");
        let dir = scratch("restart");
        let mut once = test_policy();
        once.max_attempts = 1;
        let client = download_client().unwrap();
        let error = download(&client, &url, &dir, "daemon", "daemon-1.0.0-koko.tar.xz", &once, &mut |_, _| {}).await.unwrap_err();
        assert!(error.to_string().contains("partial download is kept"), "{error:#}");
        assert_eq!(std::fs::metadata(dir.join("daemon-1.0.0-koko.tar.xz.part")).unwrap().len(), 50);
        let done = download(&client, &url, &dir, "daemon", "daemon-1.0.0-koko.tar.xz", &test_policy(), &mut |_, _| {}).await.unwrap();
        assert_eq!(std::fs::read(&done).unwrap(), PAYLOAD);
        assert_eq!(ranges.lock().unwrap().last().cloned().flatten().as_deref(), Some("50"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_server_without_ranges_restarts_cleanly() {
        let app = Router::new().route(
            "/artifact",
            get(|| async {
                Response::builder()
                    .header(header::CONTENT_LENGTH, PAYLOAD.len())
                    .body(Body::from(axum::body::Bytes::copy_from_slice(PAYLOAD)))
                    .unwrap()
            }),
        );
        let base = serve(app).await;
        let url = format!("{base}/artifact");
        let dir = scratch("no-range");
        seed_partial(&dir, "daemon-1.0.0-koko.tar.xz", &url, &PAYLOAD[..40], Some("\"v1\""));
        let done = download(&download_client().unwrap(), &url, &dir, "daemon", "daemon-1.0.0-koko.tar.xz", &test_policy(), &mut |_, _| {})
            .await
            .unwrap();
        assert_eq!(std::fs::read(&done).unwrap(), PAYLOAD, "the 200 answer replaced the partial instead of splicing onto it");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_changed_artifact_discards_the_partial() {
        // The partial was keyed to ETag "v0"; the server now serves "v1", so If-Range
        // misses and the 200 answer restarts the file. The seeded prefix is garbage
        // that must not survive into the result.
        let seen = Seen::default();
        let base = serve(range_server(seen.clone())).await;
        let url = format!("{base}/artifact");
        let dir = scratch("changed");
        seed_partial(&dir, "daemon-1.0.0-koko.tar.xz", &url, &[b'X'; 40], Some("\"v0\""));
        let done = download(&download_client().unwrap(), &url, &dir, "daemon", "daemon-1.0.0-koko.tar.xz", &test_policy(), &mut |_, _| {})
            .await
            .unwrap();
        assert_eq!(std::fs::read(&done).unwrap(), PAYLOAD);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_overlong_or_unkeyed_partial_is_discarded() {
        let seen = Seen::default();
        let base = serve(range_server(seen.clone())).await;
        let url = format!("{base}/artifact");
        let dir = scratch("overlong");
        let mut overlong = PAYLOAD.to_vec();
        overlong.extend_from_slice(b"extra");
        seed_partial(&dir, "daemon-1.0.0-koko.tar.xz", &url, &overlong, Some("\"v1\""));
        let done = download(&download_client().unwrap(), &url, &dir, "daemon", "daemon-1.0.0-koko.tar.xz", &test_policy(), &mut |_, _| {})
            .await
            .unwrap();
        assert_eq!(std::fs::read(&done).unwrap(), PAYLOAD);
        assert_eq!(seen.ranges.lock().unwrap().as_slice(), [None], "no resume was attempted from the overlong partial");

        // A partial with no sidecar record cannot be keyed to the feed.
        std::fs::write(dir.join("daemon-1.0.0-koko.tar.xz.part"), &PAYLOAD[..40]).unwrap();
        let done = download(&download_client().unwrap(), &url, &dir, "daemon", "daemon-1.0.0-koko.tar.xz", &test_policy(), &mut |_, _| {})
            .await
            .unwrap();
        assert_eq!(std::fs::read(&done).unwrap(), PAYLOAD);
        assert_eq!(seen.ranges.lock().unwrap().last().cloned().flatten(), None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_complete_partial_finishes_without_a_body_transfer() {
        let seen = Seen::default();
        let base = serve(range_server(seen.clone())).await;
        let url = format!("{base}/artifact");
        let dir = scratch("complete");
        seed_partial(&dir, "daemon-1.0.0-koko.tar.xz", &url, PAYLOAD, Some("\"v1\""));
        let done = download(&download_client().unwrap(), &url, &dir, "daemon", "daemon-1.0.0-koko.tar.xz", &test_policy(), &mut |_, _| {})
            .await
            .unwrap();
        assert_eq!(std::fs::read(&done).unwrap(), PAYLOAD);
        assert_eq!(seen.ranges.lock().unwrap().as_slice(), [Some(format!("bytes={}-", PAYLOAD.len()))], "the 416 answer completed it");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stalled_transfer_aborts_and_reports() {
        let app = Router::new().route(
            "/artifact",
            get(|| async {
                // Headers and 10 bytes, then silence with the connection held open.
                let stream = futures::stream::once(async { Ok::<_, std::io::Error>(axum::body::Bytes::copy_from_slice(&PAYLOAD[..10])) })
                    .chain(futures::stream::pending());
                Response::builder().header(header::CONTENT_LENGTH, PAYLOAD.len()).body(Body::from_stream(stream)).unwrap()
            }),
        );
        let base = serve(app).await;
        let url = format!("{base}/artifact");
        let dir = scratch("stall");
        let started = Instant::now();
        let error = download(&download_client().unwrap(), &url, &dir, "daemon", "daemon-1.0.0-koko.tar.xz", &test_policy(), &mut |_, _| {})
            .await
            .unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(10), "the caps bound the stall: {:?}", started.elapsed());
        assert!(error.to_string().contains("stalled"), "{error:#}");
        assert_eq!(
            std::fs::metadata(dir.join("daemon-1.0.0-koko.tar.xz.part")).unwrap().len(),
            10,
            "received bytes stay for the next attempt"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_refused_download_fails_without_retrying() {
        let app = Router::new().route("/artifact", get(|| async { StatusCode::NOT_FOUND }));
        let base = serve(app).await;
        let url = format!("{base}/artifact");
        let dir = scratch("refused");
        let error = download(&download_client().unwrap(), &url, &dir, "daemon", "daemon-1.0.0-koko.tar.xz", &test_policy(), &mut |_, _| {})
            .await
            .unwrap_err();
        assert!(error.to_string().contains("refused"), "{error:#}");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn parses_content_ranges() {
        assert_eq!(parse_content_range("bytes 40-119/120"), Some((40, Some(120))));
        assert_eq!(parse_content_range("bytes 40-119/*"), Some((40, None)));
        assert_eq!(parse_content_range("items 0-1/2"), None);
        assert_eq!(parse_unsatisfiable_total("bytes */120"), Some(120));
        assert_eq!(parse_unsatisfiable_total("bytes 0-1/120"), None);
    }
}

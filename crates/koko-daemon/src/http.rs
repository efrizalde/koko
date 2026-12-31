//! Plain HTTP routes beside the WebSocket: health, pairing, and assets.

use axum::body::Bytes;
use axum::extract::rejection::{PathRejection, QueryRejection};
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{
    Json, Router,
    routing::{MethodRouter, any, get, post},
};
use chrono::Utc;
use koko_protocol::methods::{AssetInfo, PairAwaitingApproval, PairClaimRequest, PairRequest, PairResponse};
use serde::Deserialize;
use uuid::Uuid;

use crate::auth::authenticate;
use crate::state::AppState;
use crate::thread_image::{ImageError, Loaded};

/// Body budget for the small JSON routes below. The daemon-wide limit is sized for asset
/// uploads, and extractors buffer the whole body before a handler can authenticate, so a
/// pairing or snapshot request must not inherit it: past this the transport answers 413
/// without the daemon holding the bytes. Real bodies are a code, a claim, or a handful of
/// scalar paging fields, well under a kilobyte.
const MAX_SMALL_JSON_BYTES: usize = 16 * 1024;

/// One route under its own body budget, tighter than the daemon-wide limit it would
/// otherwise inherit.
fn budgeted<S: Clone + Send + Sync + 'static>(route: MethodRouter<S>, bytes: usize) -> MethodRouter<S> {
    route.layer(DefaultBodyLimit::max(bytes))
}

/// A typed path segment, parsed by the extractor but answered here. The
/// extractor's own rejection quotes the segment it could not parse and
/// runs before the handler can authenticate, so handlers take the result
/// and settle it after their cheap refusals, with one fixed line.
fn parsed_path<T>(result: Result<Path<T>, PathRejection>) -> Result<T, Box<Response>> {
    result.map(|Path(value)| value).map_err(|_| Box::new((StatusCode::BAD_REQUEST, "invalid path").into_response()))
}

/// A typed query string, same rule as [`parsed_path`]: the extractor's
/// rejection names the field and can quote its value, so the answer is
/// one fixed line after authentication.
fn parsed_query<T>(result: Result<Query<T>, QueryRejection>) -> Result<T, Box<Response>> {
    result.map(|Query(value)| value).map_err(|_| Box::new((StatusCode::BAD_REQUEST, "invalid query").into_response()))
}

/// Parse a JSON request body by hand instead of through the `Json` extractor.
/// The extractor runs before the handler, so its rejection answers before any
/// cheap refusal (origin, rate limit, shutdown) and its message quotes
/// supplied values, such as an unknown enum variant. Handlers take `Bytes`,
/// run their cheap refusals first, then parse here and answer one fixed line.
pub(crate) fn parse_json_body<T: serde::de::DeserializeOwned>(body: &[u8], message: &'static str) -> Result<T, &'static str> {
    serde_json::from_slice(body).map_err(|_| message)
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/links/icon", get(get_link_icon).options(asset_preflight))
        .route("/health", get(health))
        .route("/artifact-preview/{ticket}", get(crate::artifacts::serve))
        .route("/visual-frame/{ticket}", get(crate::visuals::serve))
        .route("/preview-files/{ticket}", get(crate::previews::files::serve_index))
        .route("/preview-files/{ticket}/", get(crate::previews::files::serve_index))
        .route("/preview-files/{ticket}/{*path}", get(crate::previews::files::serve))
        .route("/preview-proxy/{ticket}", any(crate::previews::proxy::serve))
        .route("/preview-proxy/{ticket}/", any(crate::previews::proxy::serve))
        .route("/preview-proxy/{ticket}/{*path}", any(crate::previews::proxy::serve))
        .route("/video/{ticket}", get(crate::thread_video::serve_player))
        .route("/video/{ticket}/media", get(crate::thread_video::serve_media))
        .route("/pdf/{ticket}", get(crate::thread_pdf::serve_viewer))
        .route("/pdf/{ticket}/", get(crate::thread_pdf::serve_viewer))
        .route("/pdf/{ticket}/media", get(crate::thread_pdf::serve_media).options(crate::thread_pdf::serve_preflight))
        .route("/pdf/{ticket}/assets/{file}", get(crate::thread_pdf::serve_asset).options(crate::thread_pdf::serve_asset_preflight))
        .route("/pair", budgeted(post(pair).options(asset_preflight), MAX_SMALL_JSON_BYTES))
        .route("/pair/claim", budgeted(post(pair_claim).options(asset_preflight), MAX_SMALL_JSON_BYTES))
        .route("/session", post(session).options(asset_preflight))
        .route("/assets", budgeted(post(upload_asset).options(asset_preflight), MAX_ASSET_BYTES))
        .route("/assets/{id}", get(get_asset).options(asset_preflight))
        .route("/exports/{id}", get(get_export).options(asset_preflight))
        .route("/assets/{id}/thumb", get(get_asset_thumb).options(asset_preflight))
        .route("/projects/{id}/icon", get(get_project_icon).options(asset_preflight))
        .route("/threads/{id}/file", get(get_thread_file).options(asset_preflight))
        .route("/threads/{id}/image", get(get_thread_image).options(asset_preflight))
        .route("/threads/{id}/diff-blob", get(get_thread_diff_blob).options(asset_preflight))
        .route("/github/image", get(get_github_image).options(asset_preflight))
        .route("/threads/{id}/snapshot", budgeted(post(post_thread_snapshot).options(asset_preflight), MAX_SMALL_JSON_BYTES))
        .route("/threads/{id}/visuals/{visual}/snapshot/{file}", get(get_visual_snapshot).options(asset_preflight))
}

#[derive(Deserialize)]
struct HealthQuery {
    challenge: Option<String>,
}

/// `GET /health`: plain `ok` as always, or with `?challenge=<hex>` the
/// readiness report `koko status` verifies (issue #291). The proof is an HMAC
/// keyed by the bootstrap token, so only the daemon recorded for a data
/// directory can answer for it; the token itself never leaves the daemon.
async fn health(State(state): State<AppState>, query: Result<Query<HealthQuery>, QueryRejection>) -> Response {
    let query = match parsed_query(query) {
        Ok(query) => query,
        Err(response) => return *response,
    };
    let Some(challenge) = query.challenge else {
        return "ok".into_response();
    };
    if !koko_client::readiness::valid_challenge(&challenge) {
        return (StatusCode::BAD_REQUEST, "challenge must be 32 to 128 hex characters").into_response();
    }
    let startup_ready = state.startup_ready.load(std::sync::atomic::Ordering::SeqCst);
    // The state projection is ready once startup finished and the store
    // answers for this daemon's own identity row.
    let projection_ready = startup_ready && matches!(state.store.meta_get("environment_id"), Ok(Some(id)) if id == state.environment_id);
    let pid = std::process::id();
    let report = koko_client::readiness::HealthReport {
        status: "ok".into(),
        pid,
        environment_id: state.environment_id.clone(),
        startup_ready,
        projection_ready,
        proof: koko_client::readiness::proof(&state.bootstrap_token, &challenge, pid, &state.environment_id),
    };
    let mut response = Json(report).into_response();
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn pair(State(state): State<AppState>, crate::ws::Peer(peer): crate::ws::Peer, headers: HeaderMap, body: Bytes) -> Response {
    let origin = allowed_asset_origin(&headers);
    if headers.contains_key(header::ORIGIN) && origin.is_none() {
        return (StatusCode::FORBIDDEN, "origin cannot pair").into_response();
    }
    let req: PairRequest = match parse_json_body(&body, "send a pairing code as a JSON object") {
        Ok(req) => req,
        Err(message) => {
            let mut response = with_asset_cors((StatusCode::BAD_REQUEST, message).into_response(), origin);
            response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            return response;
        }
    };
    let response = match state.pairing.redeem_from(&state.store, &req.code, req.device_name, peer.map(|p| p.ip())) {
        Ok(crate::access::PairOutcome::Paired(redeemed)) => paired(&state, redeemed),
        Ok(crate::access::PairOutcome::AwaitingApproval { claim, expires_at }) => (
            StatusCode::ACCEPTED,
            Json(PairAwaitingApproval { claim: Some(claim), environment_id: state.environment_id.clone(), expires_at }),
        )
            .into_response(),
        Err(e) if e.is::<crate::access::PairingRateLimited>() => (StatusCode::TOO_MANY_REQUESTS, e.to_string()).into_response(),
        Err(e) if e.is::<crate::access::ReservedDeviceName>() => (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
        Err(e) => (StatusCode::UNAUTHORIZED, e.to_string()).into_response(),
    };
    let mut response = with_asset_cors(response, origin);
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn paired(state: &AppState, redeemed: crate::access::RedeemedPairing) -> Response {
    Json(PairResponse {
        token: redeemed.token,
        scopes: redeemed.scopes,
        environment_id: state.environment_id.clone(),
        role: Some(redeemed.role),
        expires_at: redeemed.expires_at,
        allowed_machines: redeemed.allowed_machines,
        allowed_projects: redeemed.allowed_projects,
    })
    .into_response()
}

/// `POST /pair/claim`: a device that used a code needing approval asks whether the host has
/// decided. Only the secret claim from `POST /pair` works here, never the code or the invitation id.
async fn pair_claim(State(state): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    let origin = allowed_asset_origin(&headers);
    if headers.contains_key(header::ORIGIN) && origin.is_none() {
        return (StatusCode::FORBIDDEN, "origin cannot pair").into_response();
    }
    let req: PairClaimRequest = match parse_json_body(&body, "send a pairing claim as a JSON object") {
        Ok(req) => req,
        Err(message) => {
            let mut response = with_asset_cors((StatusCode::BAD_REQUEST, message).into_response(), origin);
            response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            return response;
        }
    };
    let response = match state.pairing.collect(&state.store, &req.claim) {
        Ok(crate::access::ClaimAnswer::Paired(redeemed)) => paired(&state, redeemed),
        Ok(crate::access::ClaimAnswer::Waiting { expires_at }) => {
            (StatusCode::ACCEPTED, Json(PairAwaitingApproval { claim: None, environment_id: state.environment_id.clone(), expires_at }))
                .into_response()
        }
        Err(e) if e.is::<crate::access::PairingRejected>() => (StatusCode::FORBIDDEN, e.to_string()).into_response(),
        Err(e) => (StatusCode::UNAUTHORIZED, e.to_string()).into_response(),
    };
    let mut response = with_asset_cors(response, origin);
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn session(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let origin = allowed_asset_origin(&headers);
    if headers.contains_key(header::ORIGIN) && origin.is_none() {
        return (StatusCode::FORBIDDEN, "origin cannot connect").into_response();
    }
    let response = match bearer(&headers).and_then(|raw| authenticate(&state.store, raw).ok().flatten()) {
        Some(principal) => match state.tickets.create(principal) {
            Ok(ticket) => Json(serde_json::json!({ "ticket": ticket })).into_response(),
            Err(_) => (StatusCode::TOO_MANY_REQUESTS, "too many pending connections").into_response(),
        },
        None => (StatusCode::UNAUTHORIZED, "invalid device credential").into_response(),
    };
    let mut response = with_asset_cors(response, origin);
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// Snapshots smaller than this are sent uncompressed: gzip would save little and cost a round of CPU.
const SNAPSHOT_GZIP_MIN_BYTES: usize = 16 * 1024;

/// `POST /threads/{id}/snapshot`: the `threads.get` result for the JSON body (`ThreadsGetParams` without
/// `thread_id`), gzip-compressed when the request accepts it. The daemon's WebSocket stack (axum 0.8 over
/// tungstenite 0.29) has no permessage-deflate, so a client on a slow link fetches a large first page here
/// instead: transcripts are JSON and shrink about 5-10x. Same token and scope as the `threads.get` RPC.
async fn post_thread_snapshot(
    State(state): State<AppState>,
    headers: HeaderMap,
    id: Result<Path<Uuid>, PathRejection>,
    body: Bytes,
) -> Response {
    let origin = allowed_asset_origin(&headers);
    if headers.contains_key(header::ORIGIN) && origin.is_none() {
        return (StatusCode::FORBIDDEN, "origin cannot read threads").into_response();
    }
    let response = thread_snapshot_inner(&state, &headers, id, body).await;
    let mut response = with_asset_cors(response, origin);
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// Parse a snapshot body into `threads.get` params. The error is one fixed
/// line: parser messages quote supplied values (a string where a number
/// belongs comes back verbatim), and a malformed body must not echo its
/// content into the answer.
fn parse_snapshot_params(body: &[u8], id: Uuid) -> Result<koko_protocol::methods::ThreadsGetParams, &'static str> {
    const MESSAGE: &str = "send threads.get params as a JSON object";
    let mut params: serde_json::Value =
        if body.is_empty() { serde_json::json!({}) } else { serde_json::from_slice(body).map_err(|_| MESSAGE)? };
    let object = params.as_object_mut().ok_or(MESSAGE)?;
    object.insert("thread_id".into(), serde_json::Value::String(id.to_string()));
    serde_json::from_value(params).map_err(|_| MESSAGE)
}

async fn thread_snapshot_inner(state: &AppState, headers: &HeaderMap, id: Result<Path<Uuid>, PathRejection>, body: Bytes) -> Response {
    let Some(raw) = bearer(headers) else { return (StatusCode::UNAUTHORIZED, "missing token").into_response() };
    let scope = koko_protocol::Scope::OrchestrationRead;
    let principal = match authenticate(&state.store, raw) {
        Ok(Some(p)) if p.has(scope) && crate::auth::effective_scopes(state, &p).contains(&scope) => p,
        Ok(Some(_)) => return (StatusCode::FORBIDDEN, "token cannot read threads").into_response(),
        _ => return (StatusCode::UNAUTHORIZED, "invalid token").into_response(),
    };
    let id = match parsed_path(id) {
        Ok(id) => id,
        Err(response) => return *response,
    };
    if principal.allowed_projects.is_some() {
        let Ok(Some(thread)) = state.store.thread_get(id) else {
            return (StatusCode::NOT_FOUND, "thread not found").into_response();
        };
        if !principal.allows_project(thread.project_id) {
            return (StatusCode::FORBIDDEN, "project access restricted").into_response();
        }
    }
    let params = match parse_snapshot_params(&body, id) {
        Ok(params) => params,
        Err(message) => return (StatusCode::BAD_REQUEST, message).into_response(),
    };
    let snapshot = match crate::rpc::thread_snapshot(state, params).await {
        Ok(snapshot) => snapshot,
        Err(error) if error.code == koko_protocol::codes::NOT_FOUND => return (StatusCode::NOT_FOUND, error.message).into_response(),
        Err(error) if error.code == koko_protocol::codes::INVALID_PARAMS => {
            return (StatusCode::BAD_REQUEST, error.message).into_response();
        }
        Err(error) => return (StatusCode::INTERNAL_SERVER_ERROR, error.message).into_response(),
    };
    let gzip = accepts_gzip(headers);
    let encoded = tokio::task::spawn_blocking(move || -> std::io::Result<(Vec<u8>, bool)> {
        let json = serde_json::to_vec(&snapshot)?;
        if !gzip || json.len() < SNAPSHOT_GZIP_MIN_BYTES {
            return Ok((json, false));
        }
        use std::io::Write;
        let mut encoder = flate2::write::GzEncoder::new(Vec::with_capacity(json.len() / 4), flate2::Compression::fast());
        encoder.write_all(&json)?;
        Ok((encoder.finish()?, true))
    })
    .await;
    let Ok(Ok((bytes, compressed))) = encoded else {
        return (StatusCode::INTERNAL_SERVER_ERROR, "could not encode the thread").into_response();
    };
    let mut response = ([(header::CONTENT_TYPE, "application/json")], bytes).into_response();
    if compressed {
        response.headers_mut().insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    }
    response.headers_mut().append(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    response
}

/// Whether `Accept-Encoding` lists gzip (or `*`) without `q=0`.
pub(crate) fn accepts_gzip(headers: &HeaderMap) -> bool {
    headers.get_all(header::ACCEPT_ENCODING).iter().filter_map(|value| value.to_str().ok()).flat_map(|value| value.split(',')).any(|item| {
        let mut parts = item.split(';').map(str::trim);
        let coding = parts.next().unwrap_or_default();
        let refused = parts.any(|param| param.strip_prefix("q=").and_then(|q| q.trim().parse::<f32>().ok()).is_some_and(|q| q <= 0.0));
        (coding.eq_ignore_ascii_case("gzip") || coding == "*") && !refused
    })
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    crate::auth::parse_bearer_header(headers, &header::AUTHORIZATION)
}

const MAX_ASSET_BYTES: usize = 50 * 1024 * 1024;

async fn upload_asset(State(state): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    let origin = allowed_asset_origin(&headers);
    if headers.contains_key(header::ORIGIN) && origin.is_none() {
        return (StatusCode::FORBIDDEN, "origin cannot upload").into_response();
    }
    let response = upload_asset_inner(&state, &headers, body).await;
    with_asset_cors(response, origin)
}

async fn upload_asset_inner(state: &AppState, headers: &HeaderMap, body: Bytes) -> Response {
    let Some(raw) = bearer(headers) else { return (StatusCode::UNAUTHORIZED, "missing token").into_response() };
    match authenticate(&state.store, raw) {
        Ok(Some(p)) if p.has(koko_protocol::Scope::OrchestrationOperate) => {}
        _ => return (StatusCode::FORBIDDEN, "token cannot upload").into_response(),
    }
    if body.len() > MAX_ASSET_BYTES {
        return (StatusCode::PAYLOAD_TOO_LARGE, "attachments are limited to 50 MB").into_response();
    }
    // A client-named upload id makes a retry idempotent (#395): a phone whose
    // first attempt landed but whose reply was lost to backgrounding or a
    // killed app re-sends with the same id and gets the same asset back
    // instead of registering a duplicate.
    let upload_id = headers.get("x-koko-upload-id").and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<Uuid>().ok());
    if let Some(id) = upload_id
        && let Ok(Some(info)) = state.store.asset_get(id)
        && tokio::fs::metadata(state.paths.assets.join(id.to_string())).await.is_ok()
    {
        return Json(info).into_response();
    }
    let mut name = headers.get("x-koko-filename").and_then(|v| v.to_str().ok()).unwrap_or("attachment").to_string();
    let mut media_type = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("application/octet-stream").to_string();
    // TIFF (what macOS puts on the clipboard for an image copied from most apps)
    // and BMP are stored as PNG: transcripts and providers take PNG, not these.
    let mut body = body;
    if matches!(body.get(..4), Some(b"II*\0" | b"MM\0*")) || body.starts_with(b"BM") {
        let bytes = body.clone();
        if let Ok(Some(png)) = tokio::task::spawn_blocking(move || crate::thumbnail::portable_png(&bytes)).await {
            body = Bytes::from(png);
            media_type = "image/png".into();
            name = converted_name(&name, "png");
        }
    }
    // An oversized still image is shrunk to a provider-sized copy at attach
    // time (#257), so the stored size is what counts against the message
    // budget and the preview and thumbnail come from the converted image.
    // A client whose resize toggle is off says so in a header and the
    // original is stored as picked. Animated images and formats with no
    // decoder here (HEIC, AVIF) are left whole by the resize itself.
    if resize_images(headers)
        && body.len() > crate::thumbnail::MAX_PROVIDER_IMAGE_BYTES
        && crate::orchestrator::image_validation::claims_image(&name, &media_type)
    {
        let bytes = body.clone();
        if let Ok(Some((resized, mime))) = tokio::task::spawn_blocking(move || crate::thumbnail::resize_oversized(&bytes)).await {
            body = Bytes::from(resized);
            media_type = mime.into();
            name = converted_name(&name, if mime == "image/png" { "png" } else { "jpg" });
        }
    }
    // Well-known text files (subtitles, transcripts, NOTICE, a `.rake`
    // file, and the rest of `text_attachments`) are plain text whatever
    // type the platform reported; store them as text so every client
    // previews them as inert plain text.
    if crate::text_attachments::is_text_attachment_name(&name) {
        media_type = "text/plain; charset=utf-8".into();
    }
    // Audio is classified by content (#412): platforms report a voice
    // note as octet-stream or video/webm, and an audio-only WebM must
    // not be stored as video. A WebM with a video track sniffs as
    // nothing here and keeps its reported type.
    if let Some(format) = crate::orchestrator::audio_capability::sniff_audio(&body[..body.len().min(64 * 1024)]) {
        media_type = format.media_type.into();
    }
    // An image is classified by its bytes (#535): a JPEG saved as `.png` is
    // stored as the JPEG it is, so previews and the model path agree. Bytes
    // that do not decode keep the reported type here; the send path turns
    // them into a readable error naming the file instead of inlining them.
    if crate::orchestrator::image_validation::claims_image(&name, &media_type) {
        let bytes = body.clone();
        if let Ok(Ok(mime)) = tokio::task::spawn_blocking(move || crate::orchestrator::image_validation::validate(&bytes)).await {
            media_type = mime.into();
        }
    }
    let id = upload_id.unwrap_or_else(Uuid::now_v7);
    if let Err(e) = std::fs::create_dir_all(&state.paths.assets) {
        return (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response();
    }
    if let Err(e) = tokio::fs::write(state.paths.assets.join(id.to_string()), &body).await {
        return (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response();
    }
    let info = AssetInfo { id, name, media_type, size: body.len() as u64, created_at: Utc::now() };
    if let Err(e) = state.store.asset_insert(&info) {
        // Two retries of one upload racing: the winner's record is the answer.
        if upload_id.is_some()
            && let Ok(Some(existing)) = state.store.asset_get(id)
        {
            return Json(existing).into_response();
        }
        return (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response();
    }
    Json(info).into_response()
}

/// Read a whole asset file, or one span of it for a ranged request, from the
/// already-opened handle the validator was minted from, so a bounded preview
/// never loads a whole large file and the bytes always belong to that version.
async fn read_span(file: &mut tokio::fs::File, span: Option<&std::ops::RangeInclusive<u64>>) -> std::io::Result<Vec<u8>> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    file.seek(std::io::SeekFrom::Start(span.map_or(0, |span| *span.start()))).await?;
    let mut bytes = Vec::new();
    match span {
        Some(span) => {
            bytes.reserve((span.end() - span.start() + 1) as usize);
            file.take(span.end() - span.start() + 1).read_to_end(&mut bytes).await?;
        }
        None => {
            file.read_to_end(&mut bytes).await?;
        }
    }
    Ok(bytes)
}

/// Whether the version a buffered asset read started from is still the file at
/// `path`, and the read got every byte it announced (#471).
async fn asset_unchanged(
    path: &std::path::Path,
    validator: &str,
    bytes: &[u8],
    span: Option<&std::ops::RangeInclusive<u64>>,
    size: u64,
) -> bool {
    let expected = span.map_or(size, |span| span.end() - span.start() + 1);
    bytes.len() as u64 == expected
        && tokio::fs::metadata(path).await.is_ok_and(|meta| crate::previews::files::range_validator(&meta) == validator)
}

/// One byte range from a `Range` header, resolved against the file size.
enum ByteRange {
    Satisfiable(std::ops::RangeInclusive<u64>),
    Unsatisfiable,
}

/// Parse a single-range `Range` header (`bytes=start-end`, `bytes=start-`,
/// `bytes=-suffix`). Anything else — multiple ranges, other units, malformed
/// numbers — reads as no range at all, and the whole file is served.
fn parse_byte_range(value: &str, size: u64) -> Option<ByteRange> {
    let spec = value.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (start, end) = spec.split_once('-')?;
    if start.is_empty() {
        let suffix: u64 = end.trim().parse().ok()?;
        if suffix == 0 {
            return Some(ByteRange::Unsatisfiable);
        }
        return Some(ByteRange::Satisfiable(size.saturating_sub(suffix)..=size - 1));
    }
    let start: u64 = start.trim().parse().ok()?;
    if start >= size {
        return Some(ByteRange::Unsatisfiable);
    }
    let end = if end.trim().is_empty() { size - 1 } else { end.trim().parse::<u64>().ok()?.min(size - 1) };
    if end < start {
        return Some(ByteRange::Unsatisfiable);
    }
    Some(ByteRange::Satisfiable(start..=end))
}

/// `name.tiff` becomes `name.png`, `photo.png` shrunk to JPEG becomes
/// `photo.jpg`; a name without an extension gains one. The stored name
/// always matches the stored bytes.
fn converted_name(name: &str, extension: &str) -> String {
    let stem = std::path::Path::new(name).file_stem().and_then(|stem| stem.to_str()).filter(|stem| !stem.is_empty()).unwrap_or("image");
    format!("{stem}.{extension}")
}

/// Whether this upload may shrink oversized still images. Resizing is on
/// unless the client's device-local toggle is off, which it reports as
/// `x-koko-resize-images: off`; an absent or unrecognized value keeps the
/// default, so older clients resize as before.
fn resize_images(headers: &HeaderMap) -> bool {
    !matches!(
        headers.get("x-koko-resize-images").and_then(|value| value.to_str().ok()).map(str::trim),
        Some(value) if value.eq_ignore_ascii_case("off") || value == "0" || value.eq_ignore_ascii_case("false")
    )
}

/// Browser WebViews preflight uploads because they carry the daemon token and
/// original filename in request headers. Keep the allow-list deliberately
/// narrow: this daemon may be loopback-only, but its bearer token is still a
/// privileged credential that arbitrary pages must not be allowed to use.
async fn asset_preflight(headers: HeaderMap) -> Response {
    let origin = allowed_asset_origin(&headers);
    if headers.contains_key(header::ORIGIN) && origin.is_none() {
        return (StatusCode::FORBIDDEN, "origin cannot upload").into_response();
    }

    let response = StatusCode::NO_CONTENT.into_response();
    let mut response = with_asset_cors(response, origin);
    response.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET, POST, OPTIONS"));
    response.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("authorization, content-type, if-none-match, x-koko-filename, x-koko-resize-images, x-koko-upload-id"),
    );
    response.headers_mut().insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
    response
}

pub(crate) fn allowed_asset_origin(headers: &HeaderMap) -> Option<HeaderValue> {
    let origin = headers.get(header::ORIGIN)?;
    let value = origin.to_str().ok()?;
    let is_tauri = matches!(value, "http://tauri.localhost" | "https://tauri.localhost" | "tauri://localhost");
    let is_local_dev = ["http://localhost:", "http://127.0.0.1:"]
        .iter()
        .any(|prefix| value.strip_prefix(prefix).is_some_and(|port| port.parse::<u16>().is_ok()));
    (is_tauri || is_local_dev).then(|| origin.clone())
}

fn with_asset_cors(mut response: Response, origin: Option<HeaderValue>) -> Response {
    if let Some(origin) = origin {
        response.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        response.headers_mut().insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static("accept-ranges, content-range, etag, x-blob-oid, x-blob-size"),
        );
        response.headers_mut().insert(header::VARY, HeaderValue::from_static("Origin"));
    }
    response
}

async fn get_asset(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>) -> Response {
    let origin = allowed_asset_origin(&headers);
    let mut response = get_asset_inner(state, headers, id).await;
    if let Some(origin) = origin {
        response.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        response.headers_mut().insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static("accept-ranges, content-range, etag, x-blob-oid, x-blob-size"),
        );
    }
    response.headers_mut().insert(header::VARY, HeaderValue::from_static("Origin"));
    response
}

/// The asset-read gate shared by the original and its thumbnail: any
/// authenticated client with `OrchestrationRead`.
fn asset_read_gate(state: &AppState, headers: &HeaderMap) -> Result<crate::auth::Principal, Box<Response>> {
    let Some(raw) = bearer(headers).or_else(|| headers.get("x-koko-token").and_then(|v| v.to_str().ok())) else {
        return Err(Box::new((StatusCode::UNAUTHORIZED, "missing token").into_response()));
    };
    let scope = koko_protocol::Scope::OrchestrationRead;
    match authenticate(&state.store, raw) {
        Ok(Some(p)) if p.has(scope) && crate::auth::effective_scopes(state, &p).contains(&scope) => Ok(p),
        Ok(Some(_)) => Err(Box::new((StatusCode::FORBIDDEN, "token cannot read assets").into_response())),
        _ => Err(Box::new((StatusCode::UNAUTHORIZED, "invalid token").into_response())),
    }
}

async fn get_project_icon(State(state): State<AppState>, headers: HeaderMap, id: Result<Path<Uuid>, PathRejection>) -> Response {
    let origin = allowed_asset_origin(&headers);
    let response = async {
        let principal = match asset_read_gate(&state, &headers) {
            Err(response) => return *response,
            Ok(principal) => principal,
        };
        let id = match parsed_path(id) {
            Ok(id) => id,
            Err(response) => return *response,
        };
        if !principal.allows_project(id) {
            return StatusCode::FORBIDDEN.into_response();
        }
        let Ok(Some(project)) = state.store.project_get(id) else { return StatusCode::NOT_FOUND.into_response() };
        let key = format!("project-icon:{id}");
        match crate::read_gate::blocking(&key, &project.name, move || Ok(crate::project_icon::load(project.path.as_ref()))).await {
            Ok(Some(icon)) => Json(icon.to_json()).into_response(),
            Ok(None) => StatusCode::NOT_FOUND.into_response(),
            Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
        }
    }
    .await;
    with_asset_cors(response, origin)
}

/// A built thread export (`threads.export`), streamed to the client that
/// asked for it. Same gate as asset reads; the archive is swept about an
/// hour after it was built.
async fn get_export(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>) -> Response {
    let origin = allowed_asset_origin(&headers);
    let mut response = get_export_inner(&state, &headers, &id).await;
    if let Some(origin) = origin {
        response.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    }
    response.headers_mut().insert(header::VARY, HeaderValue::from_static("Origin"));
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn get_export_inner(state: &AppState, headers: &HeaderMap, id: &str) -> Response {
    if let Err(response) = asset_read_gate(state, headers) {
        return *response;
    }
    let Some(path) = crate::thread_export::export_file(&state.paths, id) else {
        return (StatusCode::NOT_FOUND, "no such export; build it again").into_response();
    };
    let Ok(file) = tokio::fs::File::open(&path).await else {
        return (StatusCode::NOT_FOUND, "no such export; build it again").into_response();
    };
    let Ok(meta) = file.metadata().await else {
        return (StatusCode::NOT_FOUND, "no such export; build it again").into_response();
    };
    let mut response = axum::body::Body::from_stream(tokio_util::io::ReaderStream::with_capacity(file, 64 * 1024)).into_response();
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/zip"));
    response.headers_mut().insert(header::CONTENT_LENGTH, HeaderValue::from(meta.len()));
    response
}

/// An upload (`/assets/<uuid>`) or media stored outside the event log
/// (`/assets/<sha256>`, issue #298), for any authenticated client.
async fn get_asset_inner(state: AppState, headers: HeaderMap, id: String) -> Response {
    if let Err(response) = asset_read_gate(&state, &headers) {
        return *response;
    }
    if koko_store::is_media_hash(&id) {
        return get_media(&state, &headers, &id).await;
    }
    let Ok(id) = id.parse::<Uuid>() else { return (StatusCode::NOT_FOUND, "no such asset").into_response() };
    let Ok(Some(info)) = state.store.asset_get(id) else { return (StatusCode::NOT_FOUND, "no such asset").into_response() };
    let path = state.paths.assets.join(id.to_string());
    let Ok(mut file) = tokio::fs::File::open(&path).await else { return (StatusCode::NOT_FOUND, "asset file missing").into_response() };
    let Ok(meta) = file.metadata().await else { return (StatusCode::NOT_FOUND, "asset file missing").into_response() };
    let size = meta.len();
    let validator = crate::previews::files::range_validator(&meta);
    // A stale or weak `If-Range` restarts from the full current file (#471).
    let range = if size == 0 || !crate::previews::files::if_range_allows(&headers, &validator) {
        None
    } else {
        headers.get(header::RANGE).and_then(|value| value.to_str().ok()).and_then(|value| parse_byte_range(value, size))
    };
    let (status, span) = match range {
        Some(ByteRange::Satisfiable(span)) => (StatusCode::PARTIAL_CONTENT, Some(span)),
        Some(ByteRange::Unsatisfiable) => {
            let mut response =
                (StatusCode::RANGE_NOT_SATISFIABLE, [(header::CONTENT_RANGE, format!("bytes */{size}"))], "range not satisfiable")
                    .into_response();
            response.headers_mut().insert(header::ETAG, HeaderValue::from_str(&validator).unwrap());
            return response;
        }
        None => (StatusCode::OK, None),
    };
    let bytes = match read_span(&mut file, span.as_ref()).await {
        Ok(bytes) => bytes,
        Err(_) => return (StatusCode::NOT_FOUND, "asset file missing").into_response(),
    };
    if !asset_unchanged(&path, &validator, &bytes, span.as_ref(), size).await {
        return (StatusCode::SERVICE_UNAVAILABLE, "the asset changed while it was read; retry").into_response();
    }
    let mut response = (
        status,
        [
            (header::CONTENT_TYPE, info.media_type),
            (header::CONTENT_DISPOSITION, format!("inline; filename=\"{}\"", info.name.replace('"', ""))),
            (header::ACCEPT_RANGES, "bytes".to_string()),
            (header::ETAG, validator),
        ],
        bytes,
    )
        .into_response();
    if let Some(span) = span {
        response
            .headers_mut()
            .insert(header::CONTENT_RANGE, HeaderValue::from_str(&format!("bytes {}-{}/{size}", span.start(), span.end())).unwrap());
    }
    response
}

/// The asset's thumbnail (`thumbnail::make`): a bounded PNG with EXIF
/// orientation applied and location metadata gone (re-encoding drops it).
/// Generated on first request — never on the send path — and cached beside
/// the asset as `<id>.thumb.png`; the cache is derived data, pruned to the
/// newest [`THUMB_CACHE_KEEP`] files and regenerated whenever one is gone.
/// A non-image asset, or an image with no static thumbnail, answers 404 so
/// clients fall back to the original.
async fn get_asset_thumb(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>) -> Response {
    let origin = allowed_asset_origin(&headers);
    let mut response = get_asset_thumb_inner(state, headers, id).await;
    if let Some(origin) = origin {
        response.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    }
    response.headers_mut().insert(header::VARY, HeaderValue::from_static("Origin"));
    response
}

/// How many derived thumbnails the assets folder keeps; older ones are
/// pruned at generation time and regenerate on demand.
const THUMB_CACHE_KEEP: usize = 512;

async fn get_asset_thumb_inner(state: AppState, headers: HeaderMap, id: String) -> Response {
    if let Err(response) = asset_read_gate(&state, &headers) {
        return *response;
    }
    // The asset file and its media type, for an upload or stored media alike.
    let (file_name, media_type) = if koko_store::is_media_hash(&id) {
        let Ok(Some((mime, _))) = state.store.media_get(&id) else { return (StatusCode::NOT_FOUND, "no such media").into_response() };
        (id.clone(), mime)
    } else {
        let Ok(uuid) = id.parse::<Uuid>() else { return (StatusCode::NOT_FOUND, "no such asset").into_response() };
        let Ok(Some(info)) = state.store.asset_get(uuid) else { return (StatusCode::NOT_FOUND, "no such asset").into_response() };
        (uuid.to_string(), info.media_type)
    };
    if !media_type.starts_with("image/") {
        return (StatusCode::NOT_FOUND, "no thumbnail for this asset").into_response();
    }
    let thumb_path = state.paths.assets.join(format!("{file_name}.thumb.png"));
    if let Ok(bytes) = tokio::fs::read(&thumb_path).await {
        return thumb_response(bytes, "image/png");
    }
    let Ok(original) = tokio::fs::read(state.paths.assets.join(&file_name)).await else {
        return (StatusCode::NOT_FOUND, "asset file missing").into_response();
    };
    if original.len() <= crate::thumbnail::MAX_ANIMATED_PREVIEW_BYTES {
        let probe = original.clone();
        if let Ok(Some(anim_mime)) = tokio::task::spawn_blocking(move || crate::thumbnail::animated_mime(&probe)).await {
            return thumb_response(original, anim_mime);
        }
    }
    // Decodes run two at a time, like thread-image previews, on the blocking pool.
    static DECODES: std::sync::LazyLock<std::sync::Arc<tokio::sync::Semaphore>> =
        std::sync::LazyLock::new(|| std::sync::Arc::new(tokio::sync::Semaphore::new(2)));
    let Ok(permit) = DECODES.clone().acquire_owned().await else {
        return (StatusCode::INTERNAL_SERVER_ERROR, "thumbnail unavailable").into_response();
    };
    let made = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        crate::thumbnail::make(&original)
    })
    .await;
    let Ok(Ok(bytes)) = made else {
        return (StatusCode::NOT_FOUND, "no thumbnail for this asset").into_response();
    };
    // Best-effort cache write; the response never waits on the prune.
    let cache_dir = state.paths.assets.clone();
    let write_path = thumb_path.clone();
    let cache_bytes = bytes.clone();
    tokio::task::spawn_blocking(move || {
        let _ = std::fs::write(&write_path, &cache_bytes);
        prune_thumb_cache(&cache_dir);
    });
    thumb_response(bytes, "image/png")
}

fn thumb_response(bytes: Vec<u8>, content_type: &str) -> Response {
    (
        [
            (header::CONTENT_TYPE, content_type.to_string()),
            (header::CONTENT_DISPOSITION, "inline".to_string()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
            // Derived from an immutable asset: it never changes.
            (header::CACHE_CONTROL, "private, max-age=31536000, immutable".to_string()),
        ],
        bytes,
    )
        .into_response()
}

/// Keep the newest [`THUMB_CACHE_KEEP`] derived thumbnails; the rest are
/// deleted and regenerate on their next request.
fn prune_thumb_cache(dir: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut thumbs: Vec<(std::time::SystemTime, std::path::PathBuf)> = entries
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().ends_with(".thumb.png"))
        .filter_map(|entry| Some((entry.metadata().ok()?.modified().ok()?, entry.path())))
        .collect();
    if thumbs.len() <= THUMB_CACHE_KEEP {
        return;
    }
    thumbs.sort_by_key(|(modified, _)| *modified);
    for (_, path) in &thumbs[..thumbs.len() - THUMB_CACHE_KEEP] {
        let _ = std::fs::remove_file(path);
    }
}

async fn get_media(state: &AppState, headers: &HeaderMap, hash: &str) -> Response {
    let Ok(Some((mime, _))) = state.store.media_get(hash) else { return (StatusCode::NOT_FOUND, "no such media").into_response() };
    let path = state.paths.assets.join(hash);
    let Ok(mut file) = tokio::fs::File::open(&path).await else { return (StatusCode::NOT_FOUND, "media file missing").into_response() };
    let Ok(meta) = file.metadata().await else { return (StatusCode::NOT_FOUND, "media file missing").into_response() };
    let size = meta.len();
    // Named by its content hash: the hash itself is the strong validator (#471).
    let validator = format!("\"{hash}\"");
    let range = if size == 0 || !crate::previews::files::if_range_allows(headers, &validator) {
        None
    } else {
        headers.get(header::RANGE).and_then(|value| value.to_str().ok()).and_then(|value| parse_byte_range(value, size))
    };
    let (status, span) = match range {
        Some(ByteRange::Satisfiable(span)) => (StatusCode::PARTIAL_CONTENT, Some(span)),
        Some(ByteRange::Unsatisfiable) => {
            let mut response =
                (StatusCode::RANGE_NOT_SATISFIABLE, [(header::CONTENT_RANGE, format!("bytes */{size}"))], "range not satisfiable")
                    .into_response();
            response.headers_mut().insert(header::ETAG, HeaderValue::from_str(&validator).unwrap());
            return response;
        }
        None => (StatusCode::OK, None),
    };
    let bytes = match read_span(&mut file, span.as_ref()).await {
        Ok(bytes) if bytes.len() as u64 == span.as_ref().map_or(size, |span| span.end() - span.start() + 1) => bytes,
        _ => return (StatusCode::NOT_FOUND, "media file missing").into_response(),
    };
    let mut response = (
        status,
        [
            (header::CONTENT_TYPE, mime),
            (header::CONTENT_DISPOSITION, "inline".to_string()),
            // The type comes from the agent's output; never let a client guess another one.
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
            // Named by its content: it never changes.
            (header::CACHE_CONTROL, "private, max-age=31536000, immutable".to_string()),
            (header::ACCEPT_RANGES, "bytes".to_string()),
            (header::ETAG, validator),
        ],
        bytes,
    )
        .into_response();
    if let Some(span) = span {
        response
            .headers_mut()
            .insert(header::CONTENT_RANGE, HeaderValue::from_str(&format!("bytes {}-{}/{size}", span.start(), span.end())).unwrap());
    }
    response
}

#[cfg(test)]
mod tests {
    use super::{
        ByteRange, MAX_SMALL_JSON_BYTES, PairClaimRequest, PairRequest, allowed_asset_origin, asset_preflight, budgeted, converted_name,
        is_markdown_blob_path, parse_byte_range, parse_json_body, parse_snapshot_params, parsed_path, parsed_query, resize_images,
    };
    use axum::http::{HeaderMap, HeaderValue, StatusCode, header};

    #[test]
    fn byte_ranges_resolve_against_the_file_size() {
        let span = |value: &str, size: u64| match parse_byte_range(value, size) {
            Some(ByteRange::Satisfiable(span)) => Some((*span.start(), *span.end())),
            Some(ByteRange::Unsatisfiable) => None,
            None => panic!("{value} should parse"),
        };
        assert_eq!(span("bytes=0-99", 1000), Some((0, 99)));
        assert_eq!(span("bytes=0-262143", 1000), Some((0, 999)), "the end clamps to the file");
        assert_eq!(span("bytes=500-", 1000), Some((500, 999)));
        assert_eq!(span("bytes=-100", 1000), Some((900, 999)));
        assert_eq!(span("bytes=-2000", 1000), Some((0, 999)));
        assert_eq!(span("bytes=1000-", 1000), None, "starting at the end is unsatisfiable");
        assert_eq!(span("bytes=50-40", 1000), None);
        assert_eq!(span("bytes=-0", 1000), None);
        assert!(parse_byte_range("bytes=0-1,5-6", 1000).is_none(), "multiple ranges fall back to the whole file");
        assert!(parse_byte_range("items=0-1", 1000).is_none());
        assert!(parse_byte_range("bytes=soon-", 1000).is_none());
    }

    #[test]
    fn mutated_snapshot_bodies_never_panic_or_echo_content_in_parse_errors() {
        const SENTINEL: &str = "sentinel-secret-value-21";
        let id = uuid::Uuid::now_v7();
        // The sentinel sits where a number belongs and inside a nested
        // budget: the slots whose parser messages quote the supplied value.
        let seeds: Vec<String> = vec![
            format!(r#"{{"transcript_limit":"{SENTINEL}"}}"#),
            format!(r#"{{"page_budget":{{"turns":"{SENTINEL}","max_rows":1,"max_bytes":1}}}}"#),
            format!(r#"{{"before_seq":"{SENTINEL}","note":"{SENTINEL}"}}"#),
            format!(r#"{{"transcript_limit":50,"include_tool_output":true,"note":"{SENTINEL}"}}"#),
        ];
        assert_eq!(parse_snapshot_params(seeds[0].as_bytes(), id).unwrap_err(), "send threads.get params as a JSON object");
        assert!(parse_snapshot_params(b"", id).is_ok(), "an empty body still means default params");
        assert!(parse_snapshot_params(b"{}", id).is_ok());
        assert!(parse_snapshot_params(b"[1,2]", id).is_err(), "a non object body is refused");
        // xorshift64*: deterministic across runs and platforms, same shape
        // as the client frame stress in ws.rs.
        let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut next = move || {
            state ^= state >> 12;
            state ^= state << 25;
            state ^= state >> 27;
            state.wrapping_mul(0x2545_f491_4f6c_dd1d)
        };
        let alphabet: &[u8] = b"{}\",:[]0123456789truefalsenull.\\ \x00\x1f";
        for round in 0..20_000u32 {
            let mut body = seeds[(next() % seeds.len() as u64) as usize].clone().into_bytes();
            for _ in 0..1 + next() % 8 {
                match next() % 4 {
                    0 if !body.is_empty() => {
                        let at = (next() % body.len() as u64) as usize;
                        body[at] = alphabet[(next() % alphabet.len() as u64) as usize];
                    }
                    1 if !body.is_empty() => {
                        let at = (next() % body.len() as u64) as usize;
                        body.remove(at);
                    }
                    2 => {
                        let at = (next() % (body.len() as u64 + 1)) as usize;
                        body.insert(at, alphabet[(next() % alphabet.len() as u64) as usize]);
                    }
                    _ => body.truncate((next() % (body.len() as u64 + 1)) as usize),
                }
            }
            if let Err(message) = parse_snapshot_params(&body, id) {
                assert!(!message.contains(SENTINEL), "round {round}: parse error echoed body content");
            }
        }
        // Nesting bombs are parse errors, not stack overflows.
        let nested = format!("{}{}", "[".repeat(10_000), "]".repeat(10_000));
        assert!(parse_snapshot_params(nested.as_bytes(), id).is_err());
    }

    #[test]
    fn mutated_json_bodies_never_panic_or_echo_content_in_parse_errors() {
        const SENTINEL: &str = "sentinel-secret-value-21";
        const MESSAGE: &str = "send it as a JSON object";
        // The sentinel sits in an enum slot and in mistyped fields: the slots
        // whose parser messages quote the supplied value back.
        let seeds: Vec<String> = vec![
            format!(r#"{{"code":"{SENTINEL}","device_name":7}}"#),
            format!(r#"{{"claim":["{SENTINEL}"]}}"#),
            format!(r#"{{"nonce":"n","to":"m","via":"{SENTINEL}","ops":[],"add":"a"}}"#),
            format!(r#"{{"from":"a","to":"b","nonce_a":"n","at":"t","scopes":"{SENTINEL}","sig":"s"}}"#),
        ];
        assert!(parse_json_body::<PairRequest>(br#"{"code":"123456"}"#, MESSAGE).is_ok());
        assert!(parse_json_body::<PairClaimRequest>(br#"{"claim":"c"}"#, MESSAGE).is_ok());
        assert_eq!(parse_json_body::<crate::network::join::Offer>(seeds[2].as_bytes(), MESSAGE).unwrap_err(), MESSAGE);
        // xorshift64*: deterministic across runs and platforms, same shape
        // as the snapshot stress above.
        let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut next = move || {
            state ^= state >> 12;
            state ^= state << 25;
            state ^= state >> 27;
            state.wrapping_mul(0x2545_f491_4f6c_dd1d)
        };
        let alphabet: &[u8] = b"{}\",:[]0123456789truefalsenull.\\ \x00\x1f";
        for round in 0..20_000u32 {
            let mut body = seeds[(next() % seeds.len() as u64) as usize].clone().into_bytes();
            for _ in 0..1 + next() % 8 {
                match next() % 4 {
                    0 if !body.is_empty() => {
                        let at = (next() % body.len() as u64) as usize;
                        body[at] = alphabet[(next() % alphabet.len() as u64) as usize];
                    }
                    1 if !body.is_empty() => {
                        let at = (next() % body.len() as u64) as usize;
                        body.remove(at);
                    }
                    2 => {
                        let at = (next() % (body.len() as u64 + 1)) as usize;
                        body.insert(at, alphabet[(next() % alphabet.len() as u64) as usize]);
                    }
                    _ => body.truncate((next() % (body.len() as u64 + 1)) as usize),
                }
            }
            let errors = [
                parse_json_body::<PairRequest>(&body, MESSAGE).err(),
                parse_json_body::<PairClaimRequest>(&body, MESSAGE).err(),
                parse_json_body::<crate::network::join::Offer>(&body, MESSAGE).err(),
                parse_json_body::<crate::network::join::MergeOffer>(&body, MESSAGE).err(),
                parse_json_body::<crate::network::session::SessionRequest>(&body, MESSAGE).err(),
            ];
            for message in errors.into_iter().flatten() {
                assert_eq!(message, MESSAGE, "round {round}");
                assert!(!message.contains(SENTINEL), "round {round}: parse error echoed body content");
            }
        }
        // Nesting bombs are parse errors, not stack overflows.
        let nested = format!("{}{}", "[".repeat(10_000), "]".repeat(10_000));
        assert!(parse_json_body::<PairRequest>(nested.as_bytes(), MESSAGE).is_err());
    }

    #[test]
    fn markdown_blob_paths_match_the_preview_kinds() {
        for path in ["README.md", "docs/guide.MDX", "notes.markdown"] {
            assert!(is_markdown_blob_path(path), "{path}");
        }
        for path in ["src/main.rs", "image.png", "archive.md.zip", "Makefile"] {
            assert!(!is_markdown_blob_path(path), "{path}");
        }
    }

    #[test]
    fn converted_uploads_are_named_for_their_new_format() {
        assert_eq!(converted_name("Screenshot 2026-11-04.tiff", "png"), "Screenshot 2026-11-04.png");
        assert_eq!(converted_name("scan.bmp", "png"), "scan.png");
        assert_eq!(converted_name("photo.png", "jpg"), "photo.jpg");
        assert_eq!(converted_name("attachment", "png"), "attachment.png");
        assert_eq!(converted_name("", "png"), "image.png");
    }

    #[test]
    fn image_resizing_is_on_unless_the_client_toggle_is_off() {
        let mut headers = HeaderMap::new();
        assert!(resize_images(&headers));
        for off in ["off", "OFF", "0", "false"] {
            headers.insert("x-koko-resize-images", HeaderValue::from_str(off).unwrap());
            assert!(!resize_images(&headers), "{off}");
        }
        headers.insert("x-koko-resize-images", HeaderValue::from_static("on"));
        assert!(resize_images(&headers));
    }

    fn headers(origin: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(header::ORIGIN, HeaderValue::from_str(origin).unwrap());
        headers
    }

    #[test]
    fn accepts_tauri_and_vite_origins() {
        for origin in ["http://tauri.localhost", "tauri://localhost", "http://localhost:1420", "http://127.0.0.1:5173"] {
            assert_eq!(allowed_asset_origin(&headers(origin)).unwrap(), origin);
        }
    }

    #[test]
    fn rejects_web_pages_and_malformed_local_ports() {
        for origin in ["https://example.com", "http://localhost:evil", "null"] {
            assert!(allowed_asset_origin(&headers(origin)).is_none());
        }
    }

    #[tokio::test]
    async fn small_json_routes_refuse_oversized_bodies_before_the_handler() {
        use std::future::IntoFuture as _;
        // The daemon-wide limit is asset-sized; a budgeted route under it must still
        // refuse a body past its own budget, and only that.
        let app = axum::Router::new()
            .route(
                "/pair",
                budgeted(axum::routing::post(|body: axum::body::Bytes| async move { body.len().to_string() }), MAX_SMALL_JSON_BYTES),
            )
            .layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(axum::serve(listener, app).into_future());
        let client = reqwest::Client::new();
        let small = client.post(format!("http://{addr}/pair")).body(vec![b'x'; MAX_SMALL_JSON_BYTES]).send().await.unwrap();
        assert_eq!(small.status(), StatusCode::OK);
        let over = client.post(format!("http://{addr}/pair")).body(vec![b'x'; MAX_SMALL_JSON_BYTES + 1]).send().await.unwrap();
        assert_eq!(over.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn malformed_url_parts_answer_fixed_lines_without_echoing() {
        use std::future::IntoFuture as _;

        use axum::extract::rejection::{PathRejection, QueryRejection};
        use axum::extract::{Path, Query};
        use axum::response::IntoResponse as _;

        // The shape every typed path and query handler now takes: the
        // extractor result is settled by the fixed line helpers, never by
        // the extractor's own rejection, which quotes the supplied value.
        async fn probe(
            id: Result<Path<uuid::Uuid>, PathRejection>,
            query: Result<Query<super::DiffBlobQuery>, QueryRejection>,
        ) -> axum::response::Response {
            let id = match parsed_path(id) {
                Ok(id) => id,
                Err(response) => return *response,
            };
            let query = match parsed_query(query) {
                Ok(query) => query,
                Err(response) => return *response,
            };
            format!("{id} {}", query.meta).into_response()
        }
        let app = axum::Router::new().route("/threads/{id}/diff-blob", axum::routing::get(probe));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(axum::serve(listener, app).into_future());
        let client = reqwest::Client::new();
        const SENTINEL: &str = "sentinel-secret-value-21";
        let bad_path = client.get(format!("http://{addr}/threads/{SENTINEL}/diff-blob?rev=abc&path=x")).send().await.unwrap();
        assert_eq!(bad_path.status(), StatusCode::BAD_REQUEST);
        assert_eq!(bad_path.text().await.unwrap(), "invalid path");
        let id = uuid::Uuid::now_v7();
        let bad_query = client.get(format!("http://{addr}/threads/{id}/diff-blob?rev=abc&path=x&meta={SENTINEL}")).send().await.unwrap();
        assert_eq!(bad_query.status(), StatusCode::BAD_REQUEST);
        assert_eq!(bad_query.text().await.unwrap(), "invalid query");
        let good = client.get(format!("http://{addr}/threads/{id}/diff-blob?rev=abc&path=x&meta=true")).send().await.unwrap();
        assert_eq!(good.status(), StatusCode::OK);
        assert_eq!(good.text().await.unwrap(), format!("{id} true"));
    }

    #[tokio::test]
    async fn attachment_preflight_returns_the_headers_webviews_require() {
        let response = asset_preflight(headers("tauri://localhost")).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert_eq!(response.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).unwrap(), "tauri://localhost");
        assert_eq!(response.headers().get(header::ACCESS_CONTROL_ALLOW_METHODS).unwrap(), "GET, POST, OPTIONS");
        assert_eq!(
            response.headers().get(header::ACCESS_CONTROL_ALLOW_HEADERS).unwrap(),
            "authorization, content-type, if-none-match, x-koko-filename, x-koko-resize-images, x-koko-upload-id"
        );
    }
}

/// A visual's transcript picture (`threads.visuals.snapshot` draws it first).
async fn get_visual_snapshot(
    State(state): State<AppState>,
    headers: HeaderMap,
    path: Result<Path<(Uuid, Uuid, String)>, PathRejection>,
) -> Response {
    let Some(raw) = bearer(&headers) else { return (StatusCode::UNAUTHORIZED, "missing token").into_response() };
    let principal = match authenticate(&state.store, raw) {
        Ok(Some(p))
            if p.has(koko_protocol::Scope::OrchestrationRead)
                && crate::auth::effective_scopes(&state, &p).contains(&koko_protocol::Scope::OrchestrationRead) =>
        {
            p
        }
        _ => return (StatusCode::FORBIDDEN, "token cannot read visuals").into_response(),
    };
    let (id, visual, file) = match parsed_path(path) {
        Ok(path) => path,
        Err(response) => return *response,
    };
    if principal.allowed_projects.is_some() {
        let Ok(Some(thread)) = state.store.thread_get(id) else {
            return (StatusCode::NOT_FOUND, "thread not found").into_response();
        };
        if !principal.allows_project(thread.project_id) {
            return (StatusCode::FORBIDDEN, "project access restricted").into_response();
        }
    }
    match crate::visuals::snapshot_file(&state.paths.root, id, visual, &file).await {
        Some(bytes) => {
            ([(header::CONTENT_TYPE, "image/png"), (header::CACHE_CONTROL, "private, max-age=31536000, immutable")], bytes).into_response()
        }
        None => (StatusCode::NOT_FOUND, "Draw this picture with threads.visuals.snapshot first.").into_response(),
    }
}

#[derive(Deserialize)]
struct ImageQuery {
    path: String,
    #[serde(default, deserialize_with = "query_flag")]
    preview: bool,
}

/// A query flag: `true`/`false`, and `1`/`0`, which desktop builds up to 0.1.9 send for `preview` (without it every
/// response-image tile from those builds was refused with a 400).
fn query_flag<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<bool, D::Error> {
    match String::deserialize(deserializer)?.as_str() {
        "true" | "1" => Ok(true),
        "false" | "0" | "" => Ok(false),
        _ => Err(serde::de::Error::custom("use true or false")),
    }
}

/// A binary-preserving download, under the same workspace and outside-folder policy as file reads.
async fn get_thread_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    id: Result<Path<Uuid>, PathRejection>,
    query: Result<Query<ImageQuery>, QueryRejection>,
) -> Response {
    let Some(raw) = bearer(&headers) else { return StatusCode::UNAUTHORIZED.into_response() };
    let principal = match authenticate(&state.store, raw) {
        Ok(Some(p)) if p.has(koko_protocol::Scope::OrchestrationRead) => p,
        Ok(Some(_)) => return StatusCode::FORBIDDEN.into_response(),
        _ => return StatusCode::UNAUTHORIZED.into_response(),
    };
    let id = match parsed_path(id) {
        Ok(id) => id,
        Err(response) => return *response,
    };
    let query = match parsed_query(query) {
        Ok(query) => query,
        Err(response) => return *response,
    };
    let Ok(Some(thread)) = state.store.thread_get(id) else { return StatusCode::NOT_FOUND.into_response() };
    if !principal.allows_project(thread.project_id) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let root = match tokio::fs::canonicalize(&thread.cwd).await {
        Ok(root) => root,
        Err(_) => return StatusCode::NOT_FOUND.into_response(),
    };
    let reference = crate::files::resolve_reference(&state.file_indexes, &root, &root, &mut None, &query.path).await;
    enum FileOrigin {
        Root(std::path::PathBuf, std::path::PathBuf),
        Outside(std::path::PathBuf, crate::files_outside::OutsideAccess),
    }
    let origin = match reference {
        Ok(crate::files::Reference::Found(relative)) => {
            crate::files::resolve(&root, &relative).ok().map(|target| FileOrigin::Root(root, target))
        }
        Ok(crate::files::Reference::Outside(file)) => {
            // The Explorer can show the project's checkout beside a worktree thread.
            // Keep the ordinary project-file policy, including credential refusals.
            let project_root = match state.store.project_get(thread.project_id) {
                Ok(Some(project)) => tokio::fs::canonicalize(project.path).await.ok(),
                _ => None,
            };
            let project_file = project_root.as_ref().and_then(|proot| {
                file.strip_prefix(proot)
                    .ok()
                    .and_then(|relative| crate::files::resolve(proot, &crate::files::relative_wire_path(relative)).ok())
            });
            if let (Some(proot), Some(target)) = (project_root, project_file.filter(|resolved| resolved == &file)) {
                Some(FileOrigin::Root(proot, target))
            } else {
                let outside = crate::files_outside::access(&state, id, false);
                outside.allows(&file).then_some(FileOrigin::Outside(file, outside))
            }
        }
        _ => None,
    };
    let Some(origin) = origin else { return StatusCode::FORBIDDEN.into_response() };
    let opened = tokio::task::spawn_blocking(move || match origin {
        FileOrigin::Root(anchor, target) => crate::files::open_verified_read(&anchor, &target),
        FileOrigin::Outside(target, outside) => crate::files_outside::open_verified(&target, &outside),
    })
    .await;
    let std_file = match opened {
        Ok(Ok(file)) => file,
        Ok(Err(error)) if error.downcast_ref::<std::io::Error>().is_some_and(|io_err| io_err.kind() == std::io::ErrorKind::NotFound) => {
            return StatusCode::NOT_FOUND.into_response();
        }
        _ => return StatusCode::FORBIDDEN.into_response(),
    };
    let file = tokio::fs::File::from_std(std_file);
    let Ok(meta) = file.metadata().await else { return StatusCode::NOT_FOUND.into_response() };
    if !meta.is_file() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let modified =
        meta.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map(|time| time.as_nanos()).unwrap_or(0);
    let etag = format!("\"{}-{modified}\"", meta.len());
    if headers.get(header::IF_NONE_MATCH).is_some_and(|value| value == etag.as_str()) {
        return StatusCode::NOT_MODIFIED.into_response();
    }
    let mut response = axum::body::Body::from_stream(tokio_util::io::ReaderStream::new(file)).into_response();
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/octet-stream"));
    response.headers_mut().insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    response.headers_mut().insert(header::CONTENT_LENGTH, HeaderValue::from(meta.len()));
    response.headers_mut().insert(header::ETAG, HeaderValue::from_str(&etag).unwrap());
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-cache"));
    response
}

async fn get_thread_image(
    State(state): State<AppState>,
    headers: HeaderMap,
    id: Result<Path<Uuid>, PathRejection>,
    query: Result<Query<ImageQuery>, QueryRejection>,
) -> Response {
    let origin = allowed_asset_origin(&headers);
    let started = std::time::Instant::now();
    // For the log line below: the parsed values when they parse, never the
    // raw segment or query a malformed request supplied.
    let log_thread = id.as_ref().ok().map(|Path(id)| id.to_string()).unwrap_or_else(|| "invalid".to_string());
    let log_preview = query.as_ref().ok().is_some_and(|Query(query)| query.preview);
    let response = async {
        let Some(raw) = bearer(&headers) else { return (StatusCode::UNAUTHORIZED, "missing token").into_response() };
        let principal = match authenticate(&state.store, raw) {
            Ok(Some(p))
                if p.has(koko_protocol::Scope::OrchestrationRead)
                    && crate::auth::effective_scopes(&state, &p).contains(&koko_protocol::Scope::OrchestrationRead) =>
            {
                p
            }
            _ => return (StatusCode::FORBIDDEN, "token cannot read images").into_response(),
        };
        let id = match parsed_path(id) {
            Ok(id) => id,
            Err(response) => return *response,
        };
        let query = match parsed_query(query) {
            Ok(query) => query,
            Err(response) => return *response,
        };
        let Ok(Some(thread)) = state.store.thread_get(id) else { return (StatusCode::NOT_FOUND, "thread not found").into_response() };
        if !principal.allows_project(thread.project_id) {
            return (StatusCode::FORBIDDEN, "project access restricted").into_response();
        }
        let home = directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf());
        let reference = query.path.clone();
        // The tile's `ETag`, sent back: a file still at that version is answered with a 304, unread (`thread_image::version`).
        let tag_kind = if query.preview { "p" } else { "o" };
        let known = headers.get(header::IF_NONE_MATCH).and_then(|value| value.to_str().ok()).and_then(|value| {
            value.trim().strip_prefix("W/\"")?.strip_suffix('"')?.strip_suffix(tag_kind)?.strip_suffix('-').map(str::to_owned)
        });
        // Finding and reading the file blocks, and a hung network mount can block it for good: it runs on the blocking
        // pool, and the request gets an answer after IMAGE_READ_TIMEOUT whatever the thread is stuck on.
        let data_root = state.paths.root.clone();
        let read = tokio::task::spawn_blocking(move || {
            // Relative references resolve against the thread's folder; one that is gone (a removed worktree) still
            // serves absolute and `~/` references.
            let cwd = std::path::PathBuf::from(&thread.cwd);
            let root = std::fs::canonicalize(&cwd).unwrap_or(cwd);
            // The live file wins while it exists, so an updated picture shows its new version. Only a gone file
            // falls back to the copy kept when the reply completed; a file the route refuses stays refused.
            match crate::thread_image::load(&root, home.as_deref(), &reference, MAX_ASSET_BYTES, known.as_deref()) {
                Err(ImageError::NotFound) => {
                    crate::kept_images::load_kept(&data_root, id, &reference, MAX_ASSET_BYTES, known.as_deref()).ok_or(ImageError::NotFound)
                }
                live => live,
            }
        });
        let image = match tokio::time::timeout(IMAGE_READ_TIMEOUT, read).await {
            Ok(Ok(Ok(Loaded::Fresh(image)))) => image,
            Ok(Ok(Ok(Loaded::Unchanged(version)))) => {
                return (
                    StatusCode::NOT_MODIFIED,
                    [(header::ETAG, image_tag(&version, tag_kind)), (header::CACHE_CONTROL, "private, no-store".into())],
                )
                    .into_response();
            }
            Ok(Ok(Err(ImageError::NotFound))) => return IMAGE_NOT_FOUND.into_response(),
            Ok(Ok(Err(ImageError::TooLarge))) => return (StatusCode::PAYLOAD_TOO_LARGE, "images are limited to 50 MB").into_response(),
            Ok(Ok(Err(ImageError::NotImage))) => {
                return (StatusCode::UNSUPPORTED_MEDIA_TYPE, "use a PNG, JPEG, GIF, WebP, or AVIF image").into_response();
            }
            Ok(Ok(Err(ImageError::Unreadable)) | Err(_)) => {
                return (StatusCode::INTERNAL_SERVER_ERROR, "unable to read image").into_response();
            }
            Err(_) => {
                return (StatusCode::GATEWAY_TIMEOUT, "Reading the image took too long. Check that its disk is connected, then retry.")
                    .into_response();
            }
        };
        let (mime, bytes, etag) = (image.mime, image.bytes, image_tag(&image.version, tag_kind));
        // Decodes run two at a time. The permit is taken once the bytes are in hand (a slow read holds none), and
        // owned inside spawn_blocking so a cancelled HTTP request cannot oversubscribe decodes.
        static DECODES: std::sync::LazyLock<std::sync::Arc<tokio::sync::Semaphore>> =
            std::sync::LazyLock::new(|| std::sync::Arc::new(tokio::sync::Semaphore::new(2)));
        let permit = if query.preview { Some(DECODES.clone().acquire_owned().await.unwrap()) } else { None };
        let (mime, bytes) = if let Some(permit) = permit {
            match tokio::task::spawn_blocking(move || {
                let _permit = permit;
                if bytes.len() <= crate::thumbnail::MAX_ANIMATED_PREVIEW_BYTES
                    && let Some(anim_mime) = crate::thumbnail::animated_mime(&bytes)
                {
                    return Ok((anim_mime, bytes));
                }
                crate::thumbnail::make(&bytes).map(|preview| ("image/png", preview))
            })
            .await
            {
                Ok(Ok((preview_mime, preview))) => (preview_mime, preview),
                _ => {
                    return (StatusCode::UNPROCESSABLE_ENTITY, "Preview unavailable for this image. Open the original image.")
                        .into_response();
                }
            }
        } else {
            (mime, bytes)
        };
        (
            [
                (header::CONTENT_TYPE, mime.to_owned()),
                (header::CACHE_CONTROL, "private, no-store".to_owned()),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
                (header::ETAG, etag),
            ],
            bytes,
        )
            .into_response()
    }
    .await;
    // Clients only see "Image unavailable"; this says which answer they got and how long it took to make.
    tracing::debug!(
        target: "koko::images",
        thread = %log_thread,
        status = response.status().as_u16(),
        preview = log_preview,
        ms = started.elapsed().as_millis() as u64,
        "thread image"
    );
    let exposed = origin.is_some();
    let mut response = with_asset_cors(response, origin);
    if exposed {
        response.headers_mut().insert(header::ACCESS_CONTROL_EXPOSE_HEADERS, HeaderValue::from_static("etag"));
    }
    response
}

/// A thread image's `ETag`: the file's version, and which answer it is for (`p` the tile's preview, `o` the original).
/// Weak, as a preview is made from the file rather than being it.
fn image_tag(version: &str, kind: &str) -> String {
    format!("W/\"{version}-{kind}\"")
}

#[derive(Deserialize)]
struct DiffBlobQuery {
    rev: String,
    path: String,
    #[serde(default)]
    repo: Option<String>,
    #[serde(default)]
    meta: bool,
}

const MAX_DIFF_IMAGE_BYTES: usize = 20 * 1024 * 1024;
/// A Markdown diff preview renders the whole document, so its blob cap is the
/// file preview's editable cap, far below the image cap.
const MAX_DIFF_MARKDOWN_BYTES: usize = 2 * 1024 * 1024;

/// Whether a diff blob path is a Markdown document the rich preview renders.
fn is_markdown_blob_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".md") || lower.ends_with(".mdx") || lower.ends_with(".markdown")
}
const DIFF_BLOB_HEADER_BYTES: usize = 64;

fn detect_binary_kind(header: &[u8], path: &str) -> (&'static str, Option<&'static str>) {
    if let Some(mime) = crate::thread_image::image_mime(header) {
        let label = match mime {
            "image/png" => "PNG image",
            "image/jpeg" => "JPEG image",
            "image/gif" => "GIF image",
            "image/webp" => "WebP image",
            "image/avif" => "AVIF image",
            _ => "Image",
        };
        return (label, Some(mime));
    }
    if header.starts_with(b"SQLite format 3\0") {
        return ("SQLite database", None);
    }
    if header.starts_with(b"%PDF-") {
        return ("PDF document", None);
    }
    if header.starts_with(b"\x00asm") {
        return ("WebAssembly module", None);
    }
    if header.starts_with(b"\x7fELF") {
        return ("ELF binary", None);
    }
    if header.starts_with(b"MZ") {
        return ("Windows executable", None);
    }
    if header.len() >= 4
        && matches!(
            &header[..4],
            b"\xcf\xfa\xed\xfe" | b"\xce\xfa\xed\xfe" | b"\xfe\xed\xfa\xcf" | b"\xfe\xed\xfa\xce" | b"\xca\xfe\xba\xbe"
        )
    {
        return ("Mach-O binary", None);
    }
    if header.starts_with(b"PK\x03\x04") {
        return ("ZIP archive", None);
    }
    if header.starts_with(b"\x1f\x8b") {
        return ("Gzip archive", None);
    }
    if header.starts_with(b"\x28\xb5\x2f\xfd") {
        return ("Zstandard archive", None);
    }
    if header.starts_with(b"BM") {
        return ("BMP image", Some("image/bmp"));
    }
    if header.starts_with(b"\x00\x00\x01\x00") {
        return ("ICO icon", Some("image/x-icon"));
    }
    if header.starts_with(b"wOFF") || header.starts_with(b"wOF2") || header.starts_with(b"\x00\x01\x00\x00") || header.starts_with(b"OTTO")
    {
        return ("Font file", None);
    }
    let ext = std::path::Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let label = match ext.as_str() {
        "db" | "sqlite" | "sqlite3" => "Database file",
        "ico" => "ICO icon",
        "bmp" => "BMP image",
        "tiff" | "tif" => "TIFF image",
        "heic" | "heif" => "HEIF image",
        "pdf" => "PDF document",
        "zip" | "tar" | "gz" | "bz2" | "xz" | "7z" | "zst" => "Archive",
        "wasm" => "WebAssembly module",
        "woff" | "woff2" | "ttf" | "otf" => "Font file",
        "mp3" | "wav" | "ogg" | "flac" | "m4a" => "Audio file",
        "mp4" | "mov" | "webm" | "mkv" => "Video file",
        "exe" | "dll" | "so" | "dylib" | "bin" => "Binary file",
        _ => "Binary file",
    };
    (label, None)
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Resolve the git repo workdir and repo-relative path for a diff blob request.
/// Single-repo threads use `thread.cwd` directly; group threads match an
/// included member folder so callers cannot escape the thread's repositories.
fn resolve_diff_blob_target<'a>(
    thread: &koko_protocol::Thread,
    repo_param: Option<&str>,
    raw_path: &'a str,
) -> Option<(std::path::PathBuf, &'a str)> {
    let base = std::path::PathBuf::from(&thread.cwd);
    if thread.members.is_empty() {
        return Some((base, raw_path));
    }
    let repo_name = repo_param.map(|r| r.trim_matches('/')).filter(|r| !r.is_empty() && *r != ".")?;
    let member = thread.members.iter().find(|m| m.included && m.path.trim_matches('/') == repo_name)?;
    let member_dir = member.worktree.as_ref().map(|w| std::path::PathBuf::from(&w.path)).unwrap_or_else(|| base.join(&member.path));
    let rel_path = raw_path.strip_prefix(&format!("{repo_name}/")).unwrap_or(raw_path);
    Some((member_dir, rel_path))
}

async fn get_thread_diff_blob(
    State(state): State<AppState>,
    headers: HeaderMap,
    id: Result<Path<Uuid>, PathRejection>,
    query: Result<Query<DiffBlobQuery>, QueryRejection>,
) -> Response {
    let origin = allowed_asset_origin(&headers);
    let response = async {
        let Some(raw) = bearer(&headers) else { return (StatusCode::UNAUTHORIZED, "missing token").into_response() };
        let principal = match authenticate(&state.store, raw) {
            Ok(Some(p))
                if p.has(koko_protocol::Scope::OrchestrationRead)
                    && crate::auth::effective_scopes(&state, &p).contains(&koko_protocol::Scope::OrchestrationRead) =>
            {
                p
            }
            _ => return (StatusCode::FORBIDDEN, "token cannot read diff blobs").into_response(),
        };
        let id = match parsed_path(id) {
            Ok(id) => id,
            Err(response) => return *response,
        };
        let query = match parsed_query(query) {
            Ok(query) => query,
            Err(response) => return *response,
        };
        if !koko_git::is_valid_oid(&query.rev) {
            return (StatusCode::BAD_REQUEST, "invalid revision").into_response();
        }
        let Ok(Some(thread)) = state.store.thread_get(id) else { return (StatusCode::NOT_FOUND, "thread not found").into_response() };
        if !principal.allows_project(thread.project_id) {
            return (StatusCode::FORBIDDEN, "project access restricted").into_response();
        }
        let Some((repo_dir, rel_path)) = resolve_diff_blob_target(&thread, query.repo.as_deref(), &query.path) else {
            return (StatusCode::BAD_REQUEST, "invalid repository path").into_response();
        };
        let repo = koko_git::Repo::new(repo_dir);
        if query.meta {
            return match repo.blob_info(&query.rev, rel_path, DIFF_BLOB_HEADER_BYTES).await {
                Ok(Some(info)) => {
                    let (kind, mime) = detect_binary_kind(&info.header, rel_path);
                    let mut res = Json(serde_json::json!({
                        "exists": true,
                        "oid": info.oid,
                        "size": info.size,
                        "kind": kind,
                        "mime": mime,
                        "header_hex": hex_encode(&info.header),
                    }))
                    .into_response();
                    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
                    res
                }
                Ok(None) => {
                    let mut res = Json(serde_json::json!({ "exists": false })).into_response();
                    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
                    res
                }
                Err(koko_git::BlobReadError::InvalidArg) => (StatusCode::BAD_REQUEST, "invalid path or revision").into_response(),
                Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "unable to inspect blob").into_response(),
            };
        }
        let markdown = is_markdown_blob_path(rel_path);
        let cap = if markdown { MAX_DIFF_MARKDOWN_BYTES } else { MAX_DIFF_IMAGE_BYTES };
        match repo.blob_bytes(&query.rev, rel_path, cap).await {
            Ok(Some(data)) => {
                // Markdown blobs serve as text for the rich diff preview, and
                // only when they really are UTF-8 text.
                let mime = if markdown {
                    if std::str::from_utf8(&data.bytes).is_err() {
                        return (StatusCode::UNSUPPORTED_MEDIA_TYPE, "blob is not UTF-8 Markdown").into_response();
                    }
                    "text/markdown; charset=utf-8"
                } else {
                    let Some(mime) = crate::thread_image::image_mime(&data.bytes) else {
                        return (StatusCode::UNSUPPORTED_MEDIA_TYPE, "blob is not a supported image").into_response();
                    };
                    mime
                };
                let mut res = (
                    [
                        (header::CONTENT_TYPE, mime),
                        (header::CACHE_CONTROL, "private, max-age=3600"),
                        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                    ],
                    data.bytes,
                )
                    .into_response();
                if let Ok(val) = HeaderValue::from_str(&data.oid) {
                    res.headers_mut().insert("x-blob-oid", val);
                }
                if let Ok(val) = HeaderValue::from_str(&data.size.to_string()) {
                    res.headers_mut().insert("x-blob-size", val);
                }
                res
            }
            Ok(None) => (StatusCode::NOT_FOUND, "blob not found").into_response(),
            Err(koko_git::BlobReadError::TooLarge { .. }) => (
                StatusCode::PAYLOAD_TOO_LARGE,
                if markdown { "Markdown exceeds 2 MB diff preview limit" } else { "image exceeds 20 MB diff preview limit" },
            )
                .into_response(),
            Err(koko_git::BlobReadError::InvalidArg) => (StatusCode::BAD_REQUEST, "invalid path or revision").into_response(),
            Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "unable to read blob").into_response(),
        }
    }
    .await;
    with_asset_cors(response, origin)
}

#[derive(Deserialize)]
struct GithubImageQuery {
    project_id: Uuid,
    url: String,
    /// The issue or pull request the image is in: a private repository's upload is found in its HTML.
    #[serde(default)]
    number: Option<u64>,
    /// Group projects: the member repository.
    #[serde(default)]
    repo: Option<String>,
}

/// An image in an issue's or a pull request's Markdown on one of GitHub's hosts, fetched by the machine that owns the
/// project, with that machine's `gh` sign-in for a private repository's uploads (`github_images.rs`). The answer is the
/// image, or a status and one sentence the client shows under the image's caption.
async fn get_github_image(
    State(state): State<AppState>,
    headers: HeaderMap,
    query: Result<Query<GithubImageQuery>, QueryRejection>,
) -> Response {
    use crate::github_images::ImageFailure;
    let origin = allowed_asset_origin(&headers);
    let started = std::time::Instant::now();
    let response = async {
        let Some(raw) = bearer(&headers) else { return (StatusCode::UNAUTHORIZED, "missing token").into_response() };
        let principal = match authenticate(&state.store, raw) {
            Ok(Some(p))
                if p.has(koko_protocol::Scope::OrchestrationRead)
                    && crate::auth::effective_scopes(&state, &p).contains(&koko_protocol::Scope::OrchestrationRead) =>
            {
                p
            }
            _ => return (StatusCode::FORBIDDEN, "token cannot read images").into_response(),
        };
        let query = match parsed_query(query) {
            Ok(query) => query,
            Err(response) => return *response,
        };
        if !principal.allows_project(query.project_id) {
            return (StatusCode::FORBIDDEN, "project access restricted").into_response();
        }
        let Ok(Some(project)) = state.store.project_get(query.project_id) else {
            return (StatusCode::NOT_FOUND, "Project not found. Refresh and try again.").into_response();
        };
        let Ok(dir) = crate::rpc::pr_dir(&project, query.repo.as_deref()) else {
            return (StatusCode::BAD_REQUEST, "That repository isn't part of this project.").into_response();
        };
        // Each image is up to 50 MB in memory: four at a time.
        static FETCHES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
        let Ok(_permit) = FETCHES.acquire().await else { return (StatusCode::SERVICE_UNAVAILABLE, "Try again.").into_response() };
        match crate::github_images::fetch("gh", &dir, query.number, &query.url).await {
            Ok((mime, bytes)) => (
                [(header::CONTENT_TYPE, mime), (header::CACHE_CONTROL, "private, no-store"), (header::X_CONTENT_TYPE_OPTIONS, "nosniff")],
                bytes,
            )
                .into_response(),
            Err(ImageFailure::NotGithub) => (StatusCode::BAD_REQUEST, "Not an image on GitHub.").into_response(),
            Err(ImageFailure::NotFound) => {
                (StatusCode::NOT_FOUND, "GitHub didn't share this image. Open it on GitHub, or check that gh can see the repository.")
                    .into_response()
            }
            Err(ImageFailure::TooLarge) => (StatusCode::PAYLOAD_TOO_LARGE, "images are limited to 50 MB").into_response(),
            Err(ImageFailure::NotImage) => {
                (StatusCode::UNSUPPORTED_MEDIA_TYPE, "use a PNG, JPEG, GIF, WebP, or AVIF image").into_response()
            }
            Err(ImageFailure::Unreachable) => {
                (StatusCode::BAD_GATEWAY, "GitHub didn't answer. Check the connection, then retry.").into_response()
            }
        }
    }
    .await;
    tracing::debug!(target: "koko::images", status = response.status().as_u16(), ms = started.elapsed().as_millis() as u64, "github image");
    with_asset_cors(response, origin)
}

/// How long finding and reading a thread's image may take: a hung network mount can hold any step.
const IMAGE_READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// A reference that names no regular file.
const IMAGE_NOT_FOUND: (StatusCode, &str) =
    (StatusCode::NOT_FOUND, "Image not found. Check the path, or retry once the agent has saved it.");

#[derive(Deserialize)]
struct LinkIconQuery {
    url: String,
}
async fn get_link_icon(State(state): State<AppState>, headers: HeaderMap, query: Result<Query<LinkIconQuery>, QueryRejection>) -> Response {
    let Some(raw) = bearer(&headers) else { return StatusCode::UNAUTHORIZED.into_response() };
    if !matches!(authenticate(&state.store, raw), Ok(Some(p)) if p.has(koko_protocol::Scope::OrchestrationRead)) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let query = match parsed_query(query) {
        Ok(query) => query,
        Err(response) => return *response,
    };
    Json(crate::link_metadata::load(&state.paths.root.join("cache"), &query.url).await).into_response()
}

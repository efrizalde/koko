//! In-app PDF viewing via ticketed byte-range streaming and a self-hosted PDF.js viewer.
//!
//! `threads.pdfs.get` validates access to either a workspace/project/outside PDF path or a stored
//! upload/media PDF, checks the `%PDF-` magic header, and mints a short-lived ticket for:
//! - `GET /pdf/{ticket}` / `GET /pdf/{ticket}/`: Koko-themed virtualized PDF.js viewer HTML
//! - `GET /pdf/{ticket}/media`: byte-range streaming (`application/pdf`, `Accept-Ranges: bytes`)
//! - `GET /pdf/{ticket}/assets/{file}`: pinned PDF.js module and worker (`pdfjs-dist@4.10.38`)

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Path as UrlPath, State};
use axum::http::{HeaderMap, HeaderName, Response, StatusCode, header};
use axum::response::IntoResponse;
use koko_protocol::codes;
use koko_protocol::methods::{ThreadPdfParams, ThreadPdfResult};
use koko_protocol::rpc::{Problem, ProblemKind, RpcError};
use tokio::io::AsyncSeekExt;
use uuid::Uuid;

use crate::previews::files::{
    RangeOutcome, allowed_preview_origin, guarded_body, host_for_csp, if_range_allows, parse_range, range_validator, relayed_prefix,
};
use crate::previews::tickets::{PdfOrigin, TicketKind};
use crate::state::AppState;

const READ_TIMEOUT: Duration = Duration::from_secs(15);
const EXPIRED: &str = "This PDF closed. Open it again from the conversation.";
const VIEWER_HTML: &str = include_str!("pdf_assets/viewer.html");
const PDF_JS_GZ: &[u8] = include_bytes!("pdf_assets/pdf.min.mjs.gz");
const PDF_WORKER_JS_GZ: &[u8] = include_bytes!("pdf_assets/pdf.worker.min.mjs.gz");
// Reviewed provenance for the vendored PDF.js assets above. The test below
// refuses drift, so an asset swap lands only with a reviewed version and
// hash change in the same diff. Recorded in THIRD_PARTY_NOTICES.md too.
#[cfg(test)]
const PDFJS_VERSION: &str = "4.10.38";
#[cfg(test)]
const PDF_JS_GZ_SHA256: &str = "305391c36155f32ebf852d1a04ccdf9807bbd6d0eb049940c5612fd840ab349e";
#[cfg(test)]
const PDF_WORKER_JS_GZ_SHA256: &str = "afbe1604882671c499934bcc89c88c37127779f960828acd62cb69687b2a79b4";

fn gunzip_static(gz: &'static [u8]) -> Result<Vec<u8>, std::io::Error> {
    let mut decoder = flate2::read::GzDecoder::new(gz);
    let mut out = Vec::with_capacity(gz.len() * 4);
    decoder.read_to_end(&mut out)?;
    Ok(out)
}

fn pdf_js_plain() -> Option<&'static [u8]> {
    static PLAIN: OnceLock<Option<Vec<u8>>> = OnceLock::new();
    PLAIN.get_or_init(|| gunzip_static(PDF_JS_GZ).ok()).as_deref()
}

fn pdf_worker_js_plain() -> Option<&'static [u8]> {
    static PLAIN: OnceLock<Option<Vec<u8>>> = OnceLock::new();
    PLAIN.get_or_init(|| gunzip_static(PDF_WORKER_JS_GZ).ok()).as_deref()
}

fn with_cors(mut builder: axum::http::response::Builder, headers: &HeaderMap, expose: bool) -> axum::http::response::Builder {
    if let Some(origin) = allowed_preview_origin(headers) {
        builder = builder.header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        if expose {
            builder = builder.header(header::ACCESS_CONTROL_EXPOSE_HEADERS, "Accept-Ranges, Content-Range, Content-Length, ETag");
        }
    }
    builder
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PdfError {
    NotFound,
    Forbidden,
    NotPdf,
}

fn check_pdf_header(file: &mut std::fs::File) -> Result<std::fs::Metadata, PdfError> {
    use std::io::{Read, Seek};
    let mut header = [0u8; 5];
    file.read_exact(&mut header).map_err(|_| PdfError::NotPdf)?;
    if &header != b"%PDF-" {
        return Err(PdfError::NotPdf);
    }
    file.rewind().map_err(|_| PdfError::NotFound)?;
    file.metadata().map_err(|_| PdfError::NotFound)
}

fn open_origin(
    state: &AppState,
    thread_id: Option<Uuid>,
    origin: &PdfOrigin,
) -> Result<(std::fs::File, std::fs::Metadata, PathBuf), PdfError> {
    let (mut file, guard_path) = match origin {
        PdfOrigin::Root { anchor, target } => {
            let file = crate::files::open_verified_read(anchor, target).map_err(|err| {
                if err.downcast_ref::<std::io::Error>().is_some_and(|io_err| io_err.kind() == std::io::ErrorKind::NotFound) {
                    PdfError::NotFound
                } else {
                    PdfError::Forbidden
                }
            })?;
            (file, target.clone())
        }
        PdfOrigin::Outside { target } => {
            let thread_id = thread_id.ok_or(PdfError::Forbidden)?;
            let outside = crate::files_outside::access(state, thread_id, false);
            if !outside.allows(target) {
                return Err(PdfError::Forbidden);
            }
            let file = crate::files_outside::open_verified(target, &outside).map_err(|err| {
                if err.downcast_ref::<std::io::Error>().is_some_and(|io_err| io_err.kind() == std::io::ErrorKind::NotFound) {
                    PdfError::NotFound
                } else {
                    PdfError::Forbidden
                }
            })?;
            (file, target.clone())
        }
        PdfOrigin::Asset { path } => {
            let file = std::fs::File::open(path).map_err(|_| PdfError::NotFound)?;
            (file, path.clone())
        }
    };
    let meta = check_pdf_header(&mut file)?;
    if !meta.is_file() {
        return Err(PdfError::NotFound);
    }
    Ok((file, meta, guard_path))
}

fn problem(code: i32, kind: ProblemKind, title: &str, hint: &str, target: &str) -> RpcError {
    let message = format!("{title}. {hint}");
    RpcError::new(code, message).with_problem(&Problem::new(kind, target).with_subject("pdf").with_copy(title, hint))
}

fn map_error(error: PdfError, target: &str) -> RpcError {
    match error {
        PdfError::NotFound => {
            problem(codes::NOT_FOUND, ProblemKind::NotFound, "PDF not found", "Check the path, or retry once the file is saved.", target)
        }
        PdfError::Forbidden => problem(
            codes::FORBIDDEN,
            ProblemKind::Permission,
            "PDF cannot be opened",
            "Allow access to this folder or choose a PDF inside the workspace.",
            target,
        ),
        PdfError::NotPdf => problem(
            codes::INVALID_PARAMS,
            ProblemKind::InvalidInput,
            "This file isn't a PDF",
            "Open it in another viewer or check that the file is a valid PDF document.",
            target,
        ),
    }
}

/// Resolve a thread PDF request to a verified origin, display name, and byte size.
async fn resolve_pdf(
    state: &AppState,
    thread: &koko_protocol::Thread,
    params: &ThreadPdfParams,
) -> Result<(PdfOrigin, String, u64), RpcError> {
    match (params.path.as_deref(), params.asset_id.as_deref()) {
        (Some(raw_path), None) => {
            let use_project = params.root.as_deref() == Some("project");
            let root = if use_project {
                let project = state
                    .store
                    .project_get(thread.project_id)
                    .map_err(|_| map_error(PdfError::NotFound, raw_path))?
                    .ok_or_else(|| map_error(PdfError::NotFound, raw_path))?;
                tokio::fs::canonicalize(project.path).await.map_err(|_| map_error(PdfError::NotFound, raw_path))?
            } else {
                tokio::fs::canonicalize(&thread.cwd).await.map_err(|_| map_error(PdfError::NotFound, raw_path))?
            };
            let reference = crate::files::resolve_reference(&state.file_indexes, &root, &root, &mut None, raw_path).await;
            let origin = match reference {
                Ok(crate::files::Reference::Found(relative)) => crate::files::resolve(&root, &relative)
                    .ok()
                    .map(|target| PdfOrigin::Root { anchor: root, target })
                    .ok_or_else(|| map_error(PdfError::Forbidden, raw_path))?,
                Ok(crate::files::Reference::Outside(file)) => {
                    let project_root = if use_project {
                        None
                    } else {
                        match state.store.project_get(thread.project_id) {
                            Ok(Some(project)) => tokio::fs::canonicalize(project.path).await.ok(),
                            _ => None,
                        }
                    };
                    let project_file = project_root.as_ref().and_then(|proot| {
                        file.strip_prefix(proot)
                            .ok()
                            .and_then(|relative| crate::files::resolve(proot, &crate::files::relative_wire_path(relative)).ok())
                    });
                    if let (Some(proot), Some(target)) = (project_root, project_file.filter(|resolved| resolved == &file)) {
                        PdfOrigin::Root { anchor: proot, target }
                    } else {
                        let outside = crate::files_outside::access(state, thread.id, false);
                        if outside.allows(&file) {
                            PdfOrigin::Outside { target: file }
                        } else {
                            return Err(map_error(PdfError::Forbidden, raw_path));
                        }
                    }
                }
                Ok(crate::files::Reference::Missing) => return Err(map_error(PdfError::NotFound, raw_path)),
                Ok(crate::files::Reference::Refused(_)) | Ok(crate::files::Reference::Ambiguous) | Err(_) => {
                    return Err(map_error(PdfError::Forbidden, raw_path));
                }
            };
            let display_name = match &origin {
                PdfOrigin::Root { target, .. } | PdfOrigin::Outside { target } | PdfOrigin::Asset { path: target } => {
                    target.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| "Document.pdf".to_string())
                }
            };
            let state_clone = state.clone();
            let thread_id = thread.id;
            let origin_clone = origin.clone();
            let check = tokio::task::spawn_blocking(move || {
                open_origin(&state_clone, Some(thread_id), &origin_clone).map(|(_, meta, _)| meta.len())
            });
            let size = match tokio::time::timeout(READ_TIMEOUT, check).await {
                Ok(Ok(Ok(size))) => size,
                Ok(Ok(Err(err))) => return Err(map_error(err, raw_path)),
                Ok(Err(_)) | Err(_) => {
                    return Err(problem(
                        codes::INTERNAL_ERROR,
                        ProblemKind::Internal,
                        "Unable to read the PDF",
                        "Check that its disk is connected, then retry.",
                        raw_path,
                    ));
                }
            };
            Ok((origin, display_name, size))
        }
        (None, Some(asset_id)) => {
            let (file_name, display_name, mime) = if koko_store::is_media_hash(asset_id) {
                let (mime, _) = state
                    .store
                    .media_get(asset_id)
                    .map_err(|_| map_error(PdfError::NotFound, asset_id))?
                    .ok_or_else(|| map_error(PdfError::NotFound, asset_id))?;
                (asset_id.to_string(), "Document.pdf".to_string(), mime)
            } else {
                let uuid = Uuid::parse_str(asset_id).map_err(|_| map_error(PdfError::NotFound, asset_id))?;
                let info = state
                    .store
                    .asset_get(uuid)
                    .map_err(|_| map_error(PdfError::NotFound, asset_id))?
                    .ok_or_else(|| map_error(PdfError::NotFound, asset_id))?;
                (uuid.to_string(), info.name, info.media_type)
            };
            let looks_pdf = mime.split(';').next().is_some_and(|base| base.trim().eq_ignore_ascii_case("application/pdf"))
                || Path::new(&display_name).extension().is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"));
            if !looks_pdf {
                return Err(map_error(PdfError::NotPdf, asset_id));
            }
            let path = state.paths.assets.join(file_name);
            let origin = PdfOrigin::Asset { path: path.clone() };
            let state_clone = state.clone();
            let thread_id = thread.id;
            let origin_clone = origin.clone();
            let check = tokio::task::spawn_blocking(move || {
                open_origin(&state_clone, Some(thread_id), &origin_clone).map(|(_, meta, _)| meta.len())
            });
            let size = match tokio::time::timeout(READ_TIMEOUT, check).await {
                Ok(Ok(Ok(size))) => size,
                Ok(Ok(Err(err))) => return Err(map_error(err, asset_id)),
                Ok(Err(_)) | Err(_) => {
                    return Err(problem(
                        codes::INTERNAL_ERROR,
                        ProblemKind::Internal,
                        "Unable to read the PDF",
                        "Try opening the attachment again.",
                        asset_id,
                    ));
                }
            };
            Ok((origin, display_name, size))
        }
        _ => Err(RpcError::invalid_params("Specify either path or asset_id.")),
    }
}

/// `threads.pdfs.get`: validate a PDF and optionally mint a ticket for `/pdf/{ticket}/`.
pub(crate) async fn get(
    state: &AppState,
    principal: Option<Uuid>,
    thread: &koko_protocol::Thread,
    params: ThreadPdfParams,
) -> Result<ThreadPdfResult, RpcError> {
    let (origin, name, size) = resolve_pdf(state, thread, &params).await?;
    let ticket = params.open.then(|| state.previews.mint(TicketKind::Pdf { origin }, thread.id, principal));
    Ok(ThreadPdfResult { name, size, mime: "application/pdf".to_string(), ticket })
}

/// `GET /pdf/{ticket}` and `GET /pdf/{ticket}/`: serve the self-hosted virtualized PDF.js viewer.
pub async fn serve_viewer(State(state): State<AppState>, headers: HeaderMap, UrlPath(ticket): UrlPath<String>) -> Response<Body> {
    let port = state.port.load(std::sync::atomic::Ordering::Relaxed);
    let prefix = relayed_prefix(&headers, state.network.pages.local_mark());
    viewer(&state.previews, port, &headers, prefix.as_deref(), &ticket)
}

fn viewer(
    tickets: &crate::previews::tickets::PreviewTickets,
    port: u16,
    headers: &HeaderMap,
    prefix: Option<&str>,
    ticket: &str,
) -> Response<Body> {
    let Some(TicketKind::Pdf { .. }) = tickets.lookup(ticket).map(|info| info.kind) else {
        return plain(StatusCode::NOT_FOUND, EXPIRED);
    };
    if Uuid::parse_str(ticket).is_err() {
        return plain(StatusCode::NOT_FOUND, EXPIRED);
    }
    let base_path = match prefix {
        Some(prefix) => format!("{prefix}/pdf/{ticket}/"),
        None => format!("/pdf/{ticket}/"),
    };
    let host = host_for_csp(headers, port);
    let http_base = format!("http://{host}{base_path}");
    let https_base = format!("https://{host}{base_path}");
    let html = VIEWER_HTML.replace("__KOKO_PDF_BASE__", &base_path);
    let policy = format!(
        "default-src 'none'; script-src 'unsafe-inline' blob: {http_base}assets/ {https_base}assets/; style-src 'unsafe-inline'; worker-src blob: {http_base}assets/ {https_base}assets/; connect-src {http_base} {https_base}; img-src data: blob:; font-src data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'"
    );
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CONTENT_SECURITY_POLICY, policy)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Body::from(html))
        .unwrap_or_default()
}

/// `OPTIONS /pdf/{ticket}/media` and `/assets/{file}`: CORS preflight so PDF.js range requests
/// and ES module imports succeed inside a sandboxed opaque iframe.
pub async fn serve_preflight(State(state): State<AppState>, headers: HeaderMap, UrlPath(ticket): UrlPath<String>) -> Response<Body> {
    preflight(&state.previews, &headers, &ticket)
}

fn preflight(tickets: &crate::previews::tickets::PreviewTickets, headers: &HeaderMap, ticket: &str) -> Response<Body> {
    let Some(TicketKind::Pdf { .. }) = tickets.lookup(ticket).map(|info| info.kind) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let builder = with_cors(Response::builder().status(StatusCode::NO_CONTENT), headers, true)
        .header(header::VARY, "Origin")
        .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, OPTIONS")
        .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range, If-Range, If-None-Match")
        .header(header::ACCESS_CONTROL_MAX_AGE, "600");
    builder.body(Body::empty()).unwrap_or_default()
}

/// `OPTIONS /pdf/{ticket}/assets/{file}`: CORS preflight for pinned PDF.js module and worker scripts.
pub async fn serve_asset_preflight(
    State(state): State<AppState>,
    headers: HeaderMap,
    UrlPath((ticket, _file)): UrlPath<(String, String)>,
) -> Response<Body> {
    preflight(&state.previews, &headers, &ticket)
}

/// `GET /pdf/{ticket}/assets/{file}`: pinned PDF.js module and worker.
pub async fn serve_asset(
    State(state): State<AppState>,
    headers: HeaderMap,
    UrlPath((ticket, file)): UrlPath<(String, String)>,
) -> Response<Body> {
    asset(&state.previews, &headers, &ticket, &file)
}

fn asset(tickets: &crate::previews::tickets::PreviewTickets, headers: &HeaderMap, ticket: &str, file: &str) -> Response<Body> {
    let Some(TicketKind::Pdf { .. }) = tickets.lookup(ticket).map(|info| info.kind) else {
        return plain(StatusCode::NOT_FOUND, EXPIRED);
    };
    let use_gzip = crate::http::accepts_gzip(headers);
    let bytes: &'static [u8] = match file {
        "pdf.min.mjs" if use_gzip => PDF_JS_GZ,
        "pdf.min.mjs" => match pdf_js_plain() {
            Some(bytes) => bytes,
            None => return plain(StatusCode::INTERNAL_SERVER_ERROR, "Unable to read PDF viewer script."),
        },
        "pdf.worker.min.mjs" if use_gzip => PDF_WORKER_JS_GZ,
        "pdf.worker.min.mjs" => match pdf_worker_js_plain() {
            Some(bytes) => bytes,
            None => return plain(StatusCode::INTERNAL_SERVER_ERROR, "Unable to read PDF viewer worker."),
        },
        _ => return plain(StatusCode::NOT_FOUND, "Asset not found."),
    };
    let mut builder = with_cors(Response::builder().status(StatusCode::OK), headers, false)
        .header(header::CONTENT_TYPE, "text/javascript; charset=utf-8")
        .header(header::CACHE_CONTROL, "private, max-age=86400, immutable")
        .header(header::VARY, "Accept-Encoding, Origin")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(HeaderName::from_static("cross-origin-resource-policy"), "cross-origin");
    if use_gzip {
        builder = builder.header(header::CONTENT_ENCODING, "gzip");
    }
    builder.body(Body::from(bytes)).unwrap_or_default()
}

/// `GET /pdf/{ticket}/media`: serve the PDF bytes with single byte-range support.
pub async fn serve_media(State(state): State<AppState>, headers: HeaderMap, UrlPath(ticket): UrlPath<String>) -> Response<Body> {
    let Some(info) = state.previews.lookup(&ticket) else {
        return plain(StatusCode::NOT_FOUND, EXPIRED);
    };
    let TicketKind::Pdf { origin } = info.kind else {
        return plain(StatusCode::NOT_FOUND, EXPIRED);
    };
    let state_clone = state.clone();
    let thread_id = info.thread_id;
    let opened = tokio::task::spawn_blocking(move || open_origin(&state_clone, thread_id, &origin));
    let (file, meta, guard_path) = match tokio::time::timeout(READ_TIMEOUT, opened).await {
        Ok(Ok(Ok(opened))) => opened,
        Ok(Ok(Err(PdfError::Forbidden))) => return plain(StatusCode::FORBIDDEN, "Access to this PDF was revoked."),
        Ok(Ok(Err(_))) => return plain(StatusCode::NOT_FOUND, "The PDF was moved or deleted."),
        _ => return plain(StatusCode::GATEWAY_TIMEOUT, "Reading the PDF took too long. Check that its disk is connected, then retry."),
    };
    let len = meta.len();
    let validator = range_validator(&meta);
    let range = match if_range_allows(&headers, &validator)
        .then(|| headers.get(header::RANGE).and_then(|value| value.to_str().ok()).map(|value| parse_range(value, len)))
        .flatten()
    {
        Some(RangeOutcome::Unsatisfiable) => {
            return with_cors(Response::builder().status(StatusCode::RANGE_NOT_SATISFIABLE), &headers, true)
                .header(header::CONTENT_RANGE, format!("bytes */{len}"))
                .header(header::ETAG, &validator)
                .header(header::VARY, "Origin")
                .body(Body::empty())
                .unwrap_or_default();
        }
        Some(RangeOutcome::Range(start, end)) => Some((start, end)),
        _ => None,
    };
    let (start, end) = range.unwrap_or((0, len.saturating_sub(1)));
    let count = if len == 0 { 0 } else { end - start + 1 };
    let mut file = tokio::fs::File::from_std(file);
    if start > 0 && file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
        return plain(StatusCode::INTERNAL_SERVER_ERROR, "Unable to read the PDF. Try again.");
    }
    let mut builder =
        with_cors(Response::builder().status(if range.is_some() { StatusCode::PARTIAL_CONTENT } else { StatusCode::OK }), &headers, true)
            .header(header::CONTENT_TYPE, "application/pdf")
            .header(header::CONTENT_LENGTH, count)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::ETAG, &validator)
            .header(header::VARY, "Origin")
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::REFERRER_POLICY, "no-referrer")
            .header(HeaderName::from_static("cross-origin-resource-policy"), "cross-origin");
    if range.is_some() {
        builder = builder.header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"));
    }
    builder.body(guarded_body(file, None, count, guard_path, validator)).unwrap_or_default()
}

fn plain(status: StatusCode, message: &'static str) -> Response<Body> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(message))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::previews::tickets::PreviewTickets;
    use axum::http::HeaderValue;

    #[test]
    fn embedded_pdfjs_assets_match_pinned_provenance() {
        use sha2::{Digest, Sha256};

        for (name, gz, expected) in
            [("pdf.min.mjs.gz", PDF_JS_GZ, PDF_JS_GZ_SHA256), ("pdf.worker.min.mjs.gz", PDF_WORKER_JS_GZ, PDF_WORKER_JS_GZ_SHA256)]
        {
            let actual: String = Sha256::digest(gz).iter().map(|byte| format!("{byte:02x}")).collect();
            assert_eq!(
                actual, expected,
                "{name} drifted from the reviewed pdfjs-dist@{PDFJS_VERSION} record: review the new asset, then update the version and hash together"
            );
            let plain = gunzip_static(gz).unwrap();
            assert!(
                plain.windows(PDFJS_VERSION.len()).any(|window| window == PDFJS_VERSION.as_bytes()),
                "{name} does not carry the pinned PDF.js version {PDFJS_VERSION}"
            );
        }
    }

    #[test]
    fn check_pdf_header_accepts_pdf_and_rejects_other_bytes() {
        let dir = std::env::temp_dir().join(format!("koko-pdf-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let good = dir.join("ok.pdf");
        std::fs::write(&good, b"%PDF-1.7\nhello").unwrap();
        let mut f = std::fs::File::open(&good).unwrap();
        assert!(check_pdf_header(&mut f).is_ok());

        let bad = dir.join("fake.pdf");
        std::fs::write(&bad, b"PK\x03\x04not a pdf").unwrap();
        let mut f2 = std::fs::File::open(&bad).unwrap();
        assert_eq!(check_pdf_header(&mut f2).unwrap_err(), PdfError::NotPdf);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn viewer_policy_pins_ticket_prefix_and_allows_http_and_https() {
        let tickets = PreviewTickets::new();
        let ticket = tickets.mint(TicketKind::Pdf { origin: PdfOrigin::Asset { path: PathBuf::from("/x/doc.pdf") } }, Uuid::new_v4(), None);
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_static("127.0.0.1:4294"));
        let res = viewer(&tickets, 4294, &headers, None, &ticket);
        assert_eq!(res.status(), StatusCode::OK);
        let csp = res.headers().get(header::CONTENT_SECURITY_POLICY).unwrap().to_str().unwrap();
        assert!(csp.contains(&format!("connect-src http://127.0.0.1:4294/pdf/{ticket}/ https://127.0.0.1:4294/pdf/{ticket}/;")), "{csp}");
        assert!(
            csp.contains(&format!(
                "script-src 'unsafe-inline' blob: http://127.0.0.1:4294/pdf/{ticket}/assets/ https://127.0.0.1:4294/pdf/{ticket}/assets/;"
            )),
            "{csp}"
        );
        assert!(csp.contains("object-src 'none'"), "{csp}");
        assert!(csp.contains("form-action 'none'"), "{csp}");
    }

    #[test]
    fn viewer_handles_relayed_prefix() {
        let tickets = PreviewTickets::new();
        let ticket = tickets.mint(TicketKind::Pdf { origin: PdfOrigin::Asset { path: PathBuf::from("/x/doc.pdf") } }, Uuid::new_v4(), None);
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_static("127.0.0.1:4294"));
        let res = viewer(&tickets, 4294, &headers, Some("/relay/m1/page/r1"), &ticket);
        let csp = res.headers().get(header::CONTENT_SECURITY_POLICY).unwrap().to_str().unwrap();
        assert!(csp.contains(&format!("https://127.0.0.1:4294/relay/m1/page/r1/pdf/{ticket}/")), "{csp}");
        assert!(csp.contains(&format!("http://127.0.0.1:4294/relay/m1/page/r1/pdf/{ticket}/")), "{csp}");
    }

    #[test]
    fn asset_route_serves_only_whitelisted_files_with_gzip_and_cors_policy() {
        let tickets = PreviewTickets::new();
        let ticket = tickets.mint(TicketKind::Pdf { origin: PdfOrigin::Asset { path: PathBuf::from("/x/doc.pdf") } }, Uuid::new_v4(), None);

        let mut gzip_null = HeaderMap::new();
        gzip_null.insert(header::ACCEPT_ENCODING, HeaderValue::from_static("gzip, deflate"));
        gzip_null.insert(header::ORIGIN, HeaderValue::from_static("null"));
        let res = asset(&tickets, &gzip_null, &ticket, "pdf.min.mjs");
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers().get(header::CONTENT_ENCODING).and_then(|v| v.to_str().ok()), Some("gzip"));
        assert_eq!(res.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).and_then(|v| v.to_str().ok()), Some("null"));
        assert_eq!(res.headers().get(header::VARY).and_then(|v| v.to_str().ok()), Some("Accept-Encoding, Origin"));
        assert_eq!(res.headers().get(header::CACHE_CONTROL).and_then(|v| v.to_str().ok()), Some("private, max-age=86400, immutable"));

        let mut plain_evil = HeaderMap::new();
        plain_evil.insert(header::ORIGIN, HeaderValue::from_static("https://evil.example"));
        let plain_res = asset(&tickets, &plain_evil, &ticket, "pdf.worker.min.mjs");
        assert_eq!(plain_res.status(), StatusCode::OK);
        assert!(plain_res.headers().get(header::CONTENT_ENCODING).is_none());
        assert!(plain_res.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

        let preflight_null = preflight(&tickets, &gzip_null, &ticket);
        assert_eq!(preflight_null.status(), StatusCode::NO_CONTENT);
        assert_eq!(preflight_null.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).and_then(|v| v.to_str().ok()), Some("null"));
        let preflight_evil = preflight(&tickets, &plain_evil, &ticket);
        assert_eq!(preflight_evil.status(), StatusCode::NO_CONTENT);
        assert!(preflight_evil.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

        assert_eq!(asset(&tickets, &gzip_null, &ticket, "../secret").status(), StatusCode::NOT_FOUND);
        assert_eq!(asset(&tickets, &gzip_null, "missing", "pdf.min.mjs").status(), StatusCode::NOT_FOUND);
    }
}

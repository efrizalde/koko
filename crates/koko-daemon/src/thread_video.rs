//! A video or audio file in an agent's reply (`![demo](out/demo.mp4)`, `[voice](out/voice.mp3)`).
//! `threads.videos.get` finds the file the way an image reference is found (`thread_image::resolve`: any folder on
//! this computer's own disks, never a network share or a device folder) and, to play it, mints a preview ticket for
//! that one file. The ticket is the only credential of the two routes a web view loads: `GET /video/{ticket}`, a
//! page that is nothing but a `<video controls>` or `<audio controls>`, and `GET /video/{ticket}/media`, the file
//! by byte range with no size limit (a player asks for the part it plays). Audio reuses the video ticket and range
//! routes on purpose: one guarded streaming path serves both, and the ticket's media type picks the player element.

use std::path::{Path, PathBuf};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Path as UrlPath, RawQuery, State};
use axum::http::{HeaderMap, HeaderName, Response, StatusCode, header};
use koko_protocol::codes;
use koko_protocol::methods::{ThreadVideoParams, ThreadVideoResult};
use koko_protocol::rpc::{Problem, ProblemKind, RpcError};
use tokio::io::AsyncSeekExt;

use crate::previews::files::{RangeOutcome, guarded_body, host_for_csp, if_range_allows, parse_range, range_validator};
use crate::previews::tickets::{PreviewTickets, TicketKind};
use crate::state::AppState;

/// How long finding or opening the file may take: a hung disk can hold any step.
const READ_TIMEOUT: Duration = Duration::from_secs(15);
const EXPIRED: &str = "This player closed. Open it again from the conversation.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum VideoError {
    /// It names no regular file on this computer's own disks.
    NotFound,
    /// Not a playable video or audio file, by its name or its content.
    NotMedia,
}

#[derive(Debug)]
pub(crate) struct Video {
    pub path: PathBuf,
    pub name: String,
    pub size: u64,
    pub mime: &'static str,
}

/// The media file a reference names: a regular file whose extension and first bytes agree on a playable video or
/// audio container. `root` is the thread's folder, `home` the user's (`~/`). Blocks.
pub(crate) fn find(root: &Path, home: Option<&Path>, reference: &str) -> Result<Video, VideoError> {
    let (path, meta) = crate::thread_image::resolve(root, home, reference).ok_or(VideoError::NotFound)?;
    let mime = media_mime(&path).ok_or(VideoError::NotMedia)?;
    let (_, meta) = open_video(&path, &meta, mime)?;
    let size = meta.len();
    let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    Ok(Video { name, size, mime, path })
}

fn open_video(path: &Path, meta: &std::fs::Metadata, mime: &str) -> Result<(std::fs::File, std::fs::Metadata), VideoError> {
    use std::io::{Read, Seek};
    let mut file = crate::thread_image::open_regular(path, meta).map_err(|_| VideoError::NotFound)?;
    // Ogg carries its codec header inside the first page, past the capture pattern; the rest decide in a few bytes.
    let want = if mime == "audio/ogg" { 32 * 1024 } else { 16 };
    let mut header = vec![0; want];
    let mut read = 0;
    while read < want {
        match file.read(&mut header[read..]) {
            Ok(0) => break,
            Ok(n) => read += n,
            Err(_) => return Err(VideoError::NotMedia),
        }
    }
    if !container(mime, &header[..read]) {
        return Err(VideoError::NotMedia);
    }
    file.rewind().map_err(|_| VideoError::NotFound)?;
    let meta = file.metadata().map_err(|_| VideoError::NotFound)?;
    Ok((file, meta))
}

/// The media type a file's extension names: the formats the embedded web views play. The audio list matches the
/// attachment classification (`AUDIO_ATTACHMENT_EXTENSIONS`); WebM stays video, since its tracks decide and a
/// reply reference carries no track information.
pub(crate) fn media_mime(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "mp4" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        "mov" => Some("video/quicktime"),
        "mp3" => Some("audio/mpeg"),
        "wav" => Some("audio/wav"),
        "m4a" => Some("audio/mp4"),
        "ogg" | "opus" => Some("audio/ogg"),
        "flac" => Some("audio/flac"),
        _ => None,
    }
}

/// Whether a reference names an audio file, for failure wording before the file is read.
fn names_audio(reference: &str) -> bool {
    media_mime(Path::new(reference)).is_some_and(|mime| mime.starts_with("audio/"))
}

/// Whether the first bytes are the container the extension promises. MP4, QuickTime and M4A share their box
/// layout (a size, then `ftyp`, or `moov`/`mdat`/`wide`/`free` in older QuickTime files); WebM is EBML. Audio
/// signatures mirror the upload sniff (`sniff_audio`), with M4A accepting any `ftyp` brand: an audio-only MP4
/// often carries a generic brand, and the player reports honestly if no audio track plays.
fn container(mime: &str, header: &[u8]) -> bool {
    match mime {
        "video/webm" => header.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]),
        "audio/wav" => header.len() >= 12 && &header[..4] == b"RIFF" && &header[8..12] == b"WAVE",
        "audio/mpeg" => {
            header.starts_with(b"ID3") || (header.len() >= 2 && header[0] == 0xff && header[1] & 0xe0 == 0xe0 && header[1] & 0x06 != 0)
        }
        "audio/flac" => header.starts_with(b"fLaC"),
        "audio/ogg" => {
            header.starts_with(b"OggS") && (header.windows(8).any(|w| w == b"OpusHead") || header.windows(7).any(|w| w == b"\x01vorbis"))
        }
        _ => matches!(header.get(4..8), Some(b"ftyp" | b"moov" | b"mdat" | b"wide" | b"free" | b"skip" | b"pnot")),
    }
}

/// `threads.videos.get`: the media file's name, size and type, and with `play` a ticket for its player.
pub(crate) async fn get(
    state: &AppState,
    principal: Option<uuid::Uuid>,
    thread: &koko_protocol::Thread,
    params: ThreadVideoParams,
) -> Result<ThreadVideoResult, RpcError> {
    let home = directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf());
    let cwd = PathBuf::from(&thread.cwd);
    let reference = params.path.clone();
    let found = tokio::task::spawn_blocking(move || {
        let root = std::fs::canonicalize(&cwd).unwrap_or(cwd);
        find(&root, home.as_deref(), &reference)
    });
    let video = match tokio::time::timeout(READ_TIMEOUT, found).await {
        Ok(Ok(Ok(video))) => video,
        Ok(Ok(Err(VideoError::NotFound))) => {
            let title = if names_audio(&params.path) { "Audio not found" } else { "Video not found" };
            return Err(problem(
                codes::NOT_FOUND,
                ProblemKind::NotFound,
                title,
                "Check the path, or retry once the agent has saved it.",
                &params.path,
            ));
        }
        Ok(Ok(Err(VideoError::NotMedia))) => {
            let (title, hint) = if names_audio(&params.path) {
                ("This file isn't audio Koko can play", "Save it as an MP3, WAV, M4A, OGG, OPUS or FLAC file.")
            } else {
                ("This file isn't a video Koko can play", "Save it as an MP4, WebM or MOV file.")
            };
            return Err(problem(codes::INVALID_PARAMS, ProblemKind::InvalidInput, title, hint, &params.path));
        }
        Ok(Err(_)) | Err(_) => {
            let title = if names_audio(&params.path) { "Unable to read the audio" } else { "Unable to read the video" };
            return Err(problem(
                codes::INTERNAL_ERROR,
                ProblemKind::Internal,
                title,
                "Check that its disk is connected, then retry.",
                &params.path,
            ));
        }
    };
    let ticket =
        params.play.then(|| state.previews.mint(TicketKind::Video { path: video.path.clone(), mime: video.mime }, thread.id, principal));
    Ok(ThreadVideoResult { name: video.name, size: video.size, mime: video.mime.to_string(), ticket })
}

fn problem(code: i32, kind: ProblemKind, title: &str, hint: &str, path: &str) -> RpcError {
    let message = format!("{title}. {hint}");
    RpcError::new(code, message).with_problem(&Problem::new(kind, path).with_subject("video").with_copy(title, hint))
}

/// `GET /video/{ticket}`: the player page. `?hold` is the same page without the video, the first page a viewer loads
/// while it sets up its frame (the desktop then loads the player itself, so the video starts once).
pub async fn serve_player(
    State(state): State<AppState>,
    headers: HeaderMap,
    UrlPath(ticket): UrlPath<String>,
    RawQuery(query): RawQuery,
) -> Response<Body> {
    let port = state.port.load(std::sync::atomic::Ordering::Relaxed);
    player(&state.previews, port, &headers, &ticket, query.as_deref() == Some("hold"))
}

fn player(tickets: &PreviewTickets, port: u16, headers: &HeaderMap, ticket: &str, hold: bool) -> Response<Body> {
    let Some(TicketKind::Video { mime, .. }) = tickets.lookup(ticket).map(|info| info.kind) else {
        return plain(StatusCode::NOT_FOUND, EXPIRED);
    };
    // A ticket is a UUID; nothing else reaches the page or its policy.
    if uuid::Uuid::parse_str(ticket).is_err() {
        return plain(StatusCode::NOT_FOUND, EXPIRED);
    }
    let media = format!("/video/{ticket}/media");
    // The ticket's media type picks the element: native controls give play and pause, the scrubber, elapsed and
    // total time, volume and replay after the end, with no page script. The audio strip follows the system
    // colour scheme so its controls sit on the card in light and dark.
    let (element, style) = if mime.starts_with("audio/") {
        (
            format!(r#"<audio controls autoplay preload="auto" src="{media}"></audio>"#),
            "html,body{margin:0;width:100%;height:100%;overflow:hidden;color-scheme:light dark;background:#f4f4f5}@media(prefers-color-scheme:dark){html,body{background:#232325}}audio{display:block;width:100%;height:100%}",
        )
    } else {
        (
            format!(r#"<video controls autoplay playsinline preload="auto" src="{media}"></video>"#),
            "html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#000}video{display:block;width:100%;height:100%;object-fit:contain;background:#000}",
        )
    };
    let element = if hold { String::new() } else { element };
    let html = format!(
        "<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><style>{style}</style>{element}"
    );
    // Sandboxed (an opaque origin), no page script, and the one media address of this ticket. `allow-scripts` is
    // there for the browser's own media controls, which some engines run as script; `script-src 'none'` still
    // refuses every script of the page.
    let policy = format!(
        "sandbox allow-scripts; default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src http://{}{media}; base-uri 'none'; form-action 'none'",
        host_for_csp(headers, port)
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

/// `GET /video/{ticket}/media`: the video's bytes, a single byte range or all of it, with its own media type.
pub async fn serve_media(State(state): State<AppState>, headers: HeaderMap, UrlPath(ticket): UrlPath<String>) -> Response<Body> {
    media(&state.previews, &headers, &ticket).await
}

pub(crate) async fn media(tickets: &PreviewTickets, headers: &HeaderMap, ticket: &str) -> Response<Body> {
    let Some(TicketKind::Video { path, mime }) = tickets.lookup(ticket).map(|info| info.kind) else {
        return plain(StatusCode::NOT_FOUND, EXPIRED);
    };
    let guard_path = path.clone();
    let opened = tokio::task::spawn_blocking(move || {
        let (resolved, meta) = crate::thread_image::resolve_local_file(&path).ok_or(VideoError::NotFound)?;
        if resolved != path {
            return Err(VideoError::NotFound);
        }
        open_video(&path, &meta, mime)
    });
    let (file, meta) = match tokio::time::timeout(READ_TIMEOUT, opened).await {
        Ok(Ok(Ok(opened))) => opened,
        Ok(Ok(Err(_))) => return plain(StatusCode::NOT_FOUND, "The file was moved or deleted."),
        _ => return plain(StatusCode::GATEWAY_TIMEOUT, "Reading the file took too long. Check that its disk is connected, then retry."),
    };
    let len = meta.len();
    let validator = range_validator(&meta);
    // A stale or weak `If-Range` restarts from the full current file, never a partial
    // range spliced onto the previous version's bytes (#471).
    let range = match if_range_allows(headers, &validator)
        .then(|| headers.get(header::RANGE).and_then(|value| value.to_str().ok()).map(|value| parse_range(value, len)))
        .flatten()
    {
        Some(RangeOutcome::Unsatisfiable) => {
            return Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{len}"))
                .header(header::ETAG, &validator)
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
        return plain(StatusCode::INTERNAL_SERVER_ERROR, "Unable to read the file. Try again.");
    }
    let mut builder = Response::builder()
        .status(if range.is_some() { StatusCode::PARTIAL_CONTENT } else { StatusCode::OK })
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, count)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::ETAG, &validator)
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
    use axum::http::HeaderValue;

    /// The start of an MP4 file: a 24-byte `ftyp` box.
    const MP4: &[u8] = b"\0\0\0\x18ftypisom\0\0\x02\0isomiso2";

    struct Dir(PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn dir() -> Dir {
        let path = std::env::temp_dir().join(format!("koko-video-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&path).unwrap();
        Dir(std::fs::canonicalize(path).unwrap())
    }

    async fn body(response: Response<Body>) -> Vec<u8> {
        axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap().to_vec()
    }

    #[test]
    fn a_video_is_an_mp4_webm_or_mov_by_name_and_content() {
        let dir = dir();
        let movie = [MP4, &[7u8; 1000][..]].concat();
        std::fs::write(dir.0.join("demo.mp4"), &movie).unwrap();
        std::fs::write(dir.0.join("clip.webm"), [0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]).unwrap();
        std::fs::write(dir.0.join("take.MOV"), b"\0\0\0\x08wide\0\0\0\0mdat").unwrap();
        std::fs::write(dir.0.join("fake.mp4"), b"<html>not a video</html>").unwrap();
        std::fs::write(dir.0.join("demo.mkv"), &movie).unwrap();
        let video = find(&dir.0, None, "demo.mp4").unwrap();
        assert_eq!((video.name.as_str(), video.size, video.mime), ("demo.mp4", movie.len() as u64, "video/mp4"));
        assert_eq!(find(&dir.0, None, "clip.webm").unwrap().mime, "video/webm");
        assert_eq!(find(&dir.0, None, &dir.0.join("take.MOV").to_string_lossy()).unwrap().mime, "video/quicktime");
        assert_eq!(find(&dir.0, None, "fake.mp4").unwrap_err(), VideoError::NotMedia);
        assert_eq!(find(&dir.0, None, "demo.mkv").unwrap_err(), VideoError::NotMedia);
        assert_eq!(find(&dir.0, None, "missing.mp4").unwrap_err(), VideoError::NotFound);
    }

    #[test]
    fn audio_is_mp3_wav_m4a_ogg_opus_or_flac_by_name_and_content() {
        let dir = dir();
        std::fs::write(dir.0.join("voice.mp3"), b"ID3\x04\x00\x00\x00\x00\x00\x00").unwrap();
        std::fs::write(dir.0.join("frame.mp3"), [0xff, 0xfb, 0x90, 0x00]).unwrap();
        std::fs::write(dir.0.join("note.wav"), b"RIFF\x24\x00\x00\x00WAVEfmt ").unwrap();
        std::fs::write(dir.0.join("memo.m4a"), b"\0\0\0\x18ftypM4A \0\0\0\0").unwrap();
        std::fs::write(dir.0.join("clip.ogg"), b"OggS\0\x02OpusHead\x01").unwrap();
        std::fs::write(dir.0.join("clip.opus"), b"OggS\0\x02\x01vorbis\0").unwrap();
        std::fs::write(dir.0.join("song.FLAC"), b"fLaC\0\0\0\x22").unwrap();
        std::fs::write(dir.0.join("fake.mp3"), b"<html>not audio</html>").unwrap();
        std::fs::write(dir.0.join("voice.aac"), b"ID3\x04\x00").unwrap();
        for (name, mime) in [
            ("voice.mp3", "audio/mpeg"),
            ("frame.mp3", "audio/mpeg"),
            ("note.wav", "audio/wav"),
            ("memo.m4a", "audio/mp4"),
            ("clip.ogg", "audio/ogg"),
            ("clip.opus", "audio/ogg"),
            ("song.FLAC", "audio/flac"),
        ] {
            assert_eq!(find(&dir.0, None, name).unwrap().mime, mime, "{name}");
        }
        assert_eq!(find(&dir.0, None, "fake.mp3").unwrap_err(), VideoError::NotMedia);
        assert_eq!(find(&dir.0, None, "voice.aac").unwrap_err(), VideoError::NotMedia);
        assert_eq!(find(&dir.0, None, "missing.mp3").unwrap_err(), VideoError::NotFound);
        assert!(names_audio("out/voice.mp3") && !names_audio("out/demo.mp4"));
    }

    #[tokio::test]
    async fn the_audio_player_page_and_ranges_serve_only_its_own_file() {
        let dir = dir();
        let path = dir.0.join("voice.mp3");
        let bytes = [b"ID3\x04\x00\x00\x00\x00\x00\x00".as_slice(), &[7u8; 1000][..]].concat();
        std::fs::write(&path, &bytes).unwrap();
        let tickets = PreviewTickets::new();
        let ticket = tickets.mint(TicketKind::Video { path: path.clone(), mime: "audio/mpeg" }, uuid::Uuid::new_v4(), None);
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_static("127.0.0.1:4294"));
        let page = String::from_utf8(body(player(&tickets, 4294, &headers, &ticket, false)).await).unwrap();
        assert!(page.contains("<audio controls") && page.contains(&format!(r#"src="/video/{ticket}/media""#)), "{page}");
        assert!(!page.contains("<video"), "{page}");
        let held = String::from_utf8(body(player(&tickets, 4294, &headers, &ticket, true)).await).unwrap();
        assert!(!held.contains("<audio"), "{held}");

        let mut range = HeaderMap::new();
        range.insert(header::RANGE, HeaderValue::from_static("bytes=10-19"));
        let response = media(&tickets, &range, &ticket).await;
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "audio/mpeg");
        assert_eq!(body(response).await, bytes[10..20]);
        // Replaced with non-audio bytes: the ticket stops serving it.
        std::fs::write(&path, b"not audio at all").unwrap();
        assert_eq!(media(&tickets, &HeaderMap::new(), &ticket).await.status(), StatusCode::NOT_FOUND);
    }

    // The image route's path rules hold: no device or kernel files, not even through a link named like a video.
    #[cfg(unix)]
    #[test]
    fn device_files_are_refused() {
        let dir = dir();
        std::os::unix::fs::symlink("/dev/zero", dir.0.join("zero.mp4")).unwrap();
        assert_eq!(find(&dir.0, None, "zero.mp4").unwrap_err(), VideoError::NotFound);
        assert_eq!(find(&dir.0, None, "/dev/zero").unwrap_err(), VideoError::NotFound);
        assert_eq!(find(&dir.0, None, "/proc/self/environ").unwrap_err(), VideoError::NotFound);
    }

    #[tokio::test]
    async fn media_is_served_by_range_with_its_type_and_no_size_limit() {
        let dir = dir();
        // Larger than the 50 MB image and preview limits.
        let len: u64 = 60 * 1024 * 1024;
        let path = dir.0.join("big.mp4");
        // Sparse: only the header is written.
        let mut file = std::fs::File::create(&path).unwrap();
        std::io::Write::write_all(&mut file, MP4).unwrap();
        file.set_len(len).unwrap();
        let tickets = PreviewTickets::new();
        let ticket = tickets.mint(TicketKind::Video { path: path.clone(), mime: "video/mp4" }, uuid::Uuid::new_v4(), None);

        let mut headers = HeaderMap::new();
        headers.insert(header::RANGE, HeaderValue::from_static("bytes=4-11"));
        let response = media(&tickets, &headers, &ticket).await;
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "video/mp4");
        assert_eq!(response.headers()[header::ACCEPT_RANGES], "bytes");
        assert_eq!(response.headers()[header::CONTENT_RANGE], format!("bytes 4-11/{len}").as_str());
        assert_eq!(body(response).await, b"ftypisom");

        // The end of a file over every other route's limit.
        headers.insert(header::RANGE, HeaderValue::from_static("bytes=-16"));
        let response = media(&tickets, &headers, &ticket).await;
        assert_eq!(response.headers()[header::CONTENT_RANGE], format!("bytes {}-{}/{len}", len - 16, len - 1).as_str());
        assert_eq!(body(response).await, [0u8; 16]);

        // No range: the whole file, announced by its length (not read here).
        let response = media(&tickets, &HeaderMap::new(), &ticket).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CONTENT_LENGTH], len.to_string().as_str());

        headers.insert(header::RANGE, HeaderValue::from_str(&format!("bytes={len}-")).unwrap());
        assert_eq!(media(&tickets, &headers, &ticket).await.status(), StatusCode::RANGE_NOT_SATISFIABLE);

        // A ticket of another kind, or none, serves nothing.
        let folder = tickets.mint(TicketKind::Files { root: dir.0.clone() }, uuid::Uuid::new_v4(), None);
        assert_eq!(media(&tickets, &HeaderMap::new(), &folder).await.status(), StatusCode::NOT_FOUND);
        assert_eq!(media(&tickets, &HeaderMap::new(), &uuid::Uuid::new_v4().to_string()).await.status(), StatusCode::NOT_FOUND);
        // If the file changed, a valid ticket still only streams a video.
        std::fs::write(&path, b"not a video").unwrap();
        assert_eq!(media(&tickets, &HeaderMap::new(), &ticket).await.status(), StatusCode::NOT_FOUND);
        // A file deleted since the ticket was minted.
        std::fs::remove_file(&path).unwrap();
        assert_eq!(media(&tickets, &HeaderMap::new(), &ticket).await.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn a_replaced_video_restarts_a_seek_and_aborts_mid_stream() {
        use futures::StreamExt;
        let dir = dir();
        let path = dir.0.join("demo.mp4");
        let movie = [MP4, &[7u8; 200_000][..]].concat();
        std::fs::write(&path, &movie).unwrap();
        let tickets = PreviewTickets::new();
        let ticket = tickets.mint(TicketKind::Video { path: path.clone(), mime: "video/mp4" }, uuid::Uuid::new_v4(), None);
        let seek = |validator: Option<String>| {
            let mut headers = HeaderMap::new();
            headers.insert(header::RANGE, HeaderValue::from_static("bytes=4-11"));
            if let Some(validator) = validator {
                headers.insert(header::IF_RANGE, HeaderValue::from_str(&validator).unwrap());
            }
            headers
        };
        let first = media(&tickets, &seek(None), &ticket).await;
        assert_eq!(first.status(), StatusCode::PARTIAL_CONTENT);
        let validator = first.headers()[header::ETAG].to_str().unwrap().to_string();
        assert!(validator.starts_with('"') && !validator.starts_with("W/"), "strong validator: {validator}");
        assert_eq!(body(first).await, b"ftypisom");
        let again = media(&tickets, &seek(Some(validator.clone())), &ticket).await;
        assert_eq!(again.status(), StatusCode::PARTIAL_CONTENT, "unchanged video keeps fast seeks");
        // Re-rendered between seeks: the stale validator gets the full current file.
        let rerendered = [MP4, &[9u8; 200_000][..]].concat();
        std::fs::write(dir.0.join("demo.mp4.new"), &rerendered).unwrap();
        std::fs::rename(dir.0.join("demo.mp4.new"), &path).unwrap();
        let stale = media(&tickets, &seek(Some(validator.clone())), &ticket).await;
        assert_eq!(stale.status(), StatusCode::OK);
        assert!(stale.headers().get(header::CONTENT_RANGE).is_none(), "no partial-range header on the restart");
        assert_ne!(stale.headers()[header::ETAG].to_str().unwrap(), validator);
        assert_eq!(body(stale).await, rerendered);
        let weak = media(&tickets, &seek(Some(format!("W/{validator}"))), &ticket).await;
        assert_eq!(weak.status(), StatusCode::OK, "a weak validator never authorizes a partial range");
        // Replaced while a range is streaming: the response aborts.
        let mut headers = HeaderMap::new();
        headers.insert(header::RANGE, HeaderValue::from_static("bytes=0-"));
        let response = media(&tickets, &headers, &ticket).await;
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        let mut stream = response.into_body().into_data_stream();
        assert!(stream.next().await.expect("first chunk").is_ok());
        std::fs::write(dir.0.join("demo.mp4.new"), &movie).unwrap();
        std::fs::rename(dir.0.join("demo.mp4.new"), &path).unwrap();
        assert!(stream.next().await.expect("the stream answers").is_err(), "replacement mid-stream aborts");
    }

    #[tokio::test]
    async fn the_player_page_loads_only_its_own_video() {
        let tickets = PreviewTickets::new();
        let ticket = tickets.mint(TicketKind::Video { path: PathBuf::from("/x/demo.mp4"), mime: "video/mp4" }, uuid::Uuid::new_v4(), None);
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_static("127.0.0.1:4294"));
        let response = player(&tickets, 4294, &headers, &ticket, false);
        assert_eq!(response.status(), StatusCode::OK);
        let policy = response.headers()[header::CONTENT_SECURITY_POLICY].to_str().unwrap().to_string();
        assert!(policy.starts_with("sandbox allow-scripts;") && !policy.contains("allow-same-origin"), "{policy}");
        assert!(policy.contains("script-src 'none'"), "{policy}");
        assert!(policy.contains(&format!("media-src http://127.0.0.1:4294/video/{ticket}/media;")), "{policy}");
        let page = String::from_utf8(body(response).await).unwrap();
        assert!(page.contains(&format!(r#"src="/video/{ticket}/media""#)) && page.contains("<video controls"), "{page}");
        let held = String::from_utf8(body(player(&tickets, 4294, &headers, &ticket, true)).await).unwrap();
        assert!(!held.contains("<video"), "{held}");
        assert_eq!(player(&tickets, 4294, &headers, "nope", false).status(), StatusCode::NOT_FOUND);
    }
}

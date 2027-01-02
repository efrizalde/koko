//! Static extension to media type map for the preview file route. No sniffing:
//! responses always carry `X-Content-Type-Options: nosniff`.

use std::path::Path;

pub fn content_type(path: &Path) -> &'static str {
    let ext = path.extension().and_then(|ext| ext.to_str()).map(str::to_ascii_lowercase).unwrap_or_default();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "xhtml" => "application/xhtml+xml; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" | "jfif" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "heic" => "image/heic",
        "heif" => "image/heif",
        "tif" | "tiff" => "image/tiff",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "opus" => "audio/ogg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "wasm" => "application/wasm",
        "txt" | "md" => "text/plain; charset=utf-8",
        "xml" => "application/xml; charset=utf-8",
        "pdf" => "application/pdf",
        "csv" => "text/csv; charset=utf-8",
        // Well-known text files (subtitles, transcripts, NOTICE, a `.rake`
        // file, and the rest of `text_attachments`) are plain text;
        // platforms report some of them under non-text types, so the name
        // decides. The arms above win first, so a preview site's `.mjs`
        // module still serves as JavaScript, and nothing here ever serves
        // as HTML or anything executable.
        _ if path.to_str().is_some_and(crate::text_attachments::is_text_attachment_name) => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Documents that receive the navigation bridge. SVG is deliberately excluded.
pub fn is_html(path: &Path) -> bool {
    matches!(path.extension().and_then(|ext| ext.to_str()).map(str::to_ascii_lowercase).as_deref(), Some("html" | "htm" | "xhtml"))
}

/// Extensions accepted as the entry document of a preview.
pub fn is_entry_document(path: &Path) -> bool {
    matches!(path.extension().and_then(|ext| ext.to_str()).map(str::to_ascii_lowercase).as_deref(), Some("html" | "htm" | "svg" | "xhtml"))
}

#[cfg(test)]
mod tests {
    use super::content_type;
    use std::path::Path;

    #[test]
    fn a_jfif_file_is_served_as_jpeg() {
        assert_eq!(content_type(Path::new("photo.jfif")), "image/jpeg");
        assert_eq!(content_type(Path::new("photo.JFIF")), "image/jpeg");
        assert_eq!(content_type(Path::new("photo.jpg")), "image/jpeg");
        assert_eq!(content_type(Path::new("photo.jfif.bak")), "application/octet-stream");
    }

    #[test]
    fn a_flac_file_is_served_as_audio() {
        assert_eq!(content_type(Path::new("take.flac")), "audio/flac");
        assert_eq!(content_type(Path::new("take.FLAC")), "audio/flac");
        assert_eq!(content_type(Path::new("take.flac.bak")), "application/octet-stream");
    }

    #[test]
    fn heic_and_tiff_photos_are_served_as_images() {
        // The client upload table names these image types; a preview page
        // referencing one must not get a generic binary type with nosniff.
        assert_eq!(content_type(Path::new("photo.heic")), "image/heic");
        assert_eq!(content_type(Path::new("photo.HEIF")), "image/heif");
        assert_eq!(content_type(Path::new("scan.tif")), "image/tiff");
        assert_eq!(content_type(Path::new("scan.TIFF")), "image/tiff");
        assert_eq!(content_type(Path::new("photo.heic.bak")), "application/octet-stream");
    }

    #[test]
    fn subtitles_and_transcripts_are_served_as_text() {
        for name in ["subs.srt", "subs.smi", "subs.sami", "chat.jsonl", "chat.ndjson", "SUBS.SRT"] {
            assert_eq!(content_type(Path::new(name)), "text/plain; charset=utf-8", "{name}");
        }
        assert_eq!(content_type(Path::new("subs.srt.bak")), "application/octet-stream");
        assert_eq!(content_type(Path::new("page.html")), "text/html; charset=utf-8", "html keeps its own type");
    }

    #[test]
    fn well_known_text_files_are_served_as_inert_text() {
        for name in [
            "NOTICE",
            "AUTHORS",
            "CONTRIBUTORS",
            "CHANGELOG",
            ".mailmap",
            ".python-version",
            "BUILD.bazel",
            "Fastfile",
            "Podfile",
            "tasks.rake",
            "gem.gemspec",
            "pod.podspec",
            "main.tf",
            "page.astro",
            "index.php",
            "run.sh",
            "query.sql",
            "paper.tex",
            "dir/NOTICE",
        ] {
            assert_eq!(content_type(Path::new(name)), "text/plain; charset=utf-8", "{name}");
        }
        assert_eq!(content_type(Path::new("NOTICE.bak")), "application/octet-stream");
        assert_eq!(content_type(Path::new("photo.png")), "image/png", "images keep their own type");
        assert_eq!(
            content_type(Path::new("app.mjs")),
            "text/javascript; charset=utf-8",
            "a preview site's module script keeps its JavaScript type"
        );
    }
}

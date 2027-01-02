//! Byte-level validation for images on their way to a model (issue #535).
//!
//! An attachment's name and reported media type come from the client, which
//! classifies by extension: an empty `.png`, a text file renamed `.jpg`, or a
//! large-file-storage pointer left by an unfetched checkout all arrive
//! claiming to be images. Inlining those bytes hands the provider a request
//! it rejects with an opaque media error, and the bad block can stay in
//! history failing later turns. So the exact bytes about to be sent are
//! checked here: the format is sniffed from the content (the real format
//! wins over the name), and formats with a decoder in the tree are fully
//! decoded, so a valid header with corrupt pixel data is caught too.
//! AVIF and HEIC have no decoder in the tree; their container structure is
//! walked instead, down to the image size declared in `meta`, which still
//! rejects header-only, truncated, and description-free files.
//! A failure becomes a readable text part naming only the file, so nothing
//! undecodable reaches the model or the stored message, and the same file
//! can be attached again once it is fixed.

use image::AnimationDecoder as _;
use image::codecs::gif::GifDecoder;
use image::codecs::png::PngDecoder;
use image::codecs::webp::WebPDecoder;
use image::{ColorType, DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};
use std::io::Cursor;

/// Decoded-pixel budget for one image. Uploads cap at 50 MB; a small file
/// can still expand enormously, and validation must not become the way a
/// decompression bomb reaches the daemon. An image past the budget is
/// refused in words instead of being sent for the provider to reject.
const MAX_DECODE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_DIMENSION: u32 = 32_768;
/// Animated formats decode every frame; bound the work the same way.
const MAX_FRAMES: usize = 10_000;

/// Why an image's bytes cannot be sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImageProblem {
    Empty,
    /// A large-file-storage pointer: the checkout never fetched the file.
    Pointer,
    /// No supported image format in the bytes at all.
    NotImage,
    /// A supported format's header, but the rest does not decode.
    Corrupt,
    /// Decodes to more than the validation budget allows.
    TooLarge,
}

impl ImageProblem {
    fn describe(self) -> &'static str {
        match self {
            Self::Empty => "the file is empty",
            Self::Pointer => "it is a large-file-storage pointer, not the image itself; fetch the real file first, then attach it again",
            Self::NotImage => "it does not contain a supported image (PNG, JPEG, GIF, WebP, AVIF, HEIC, BMP or TIFF)",
            Self::Corrupt => "it is corrupt or truncated and could not be decoded",
            Self::TooLarge => "it is too large to send as an image",
        }
    }
}

/// The text part that stands in for an image that cannot be sent. It names
/// only the file (never a path), so the model and the person both read what
/// went wrong and the session carries on without the bad block.
pub(crate) fn error_text(name: Option<&str>, problem: ImageProblem) -> String {
    let label = name.map(file_label).filter(|label| !label.is_empty());
    match label {
        Some(label) => format!("[attached image {label} could not be sent: {}.]", problem.describe()),
        None => format!("[attached image could not be sent: {}.]", problem.describe()),
    }
}

/// A file name safe to show in a message: basename only, no brackets,
/// control characters or invisible direction marks, bounded. A name is
/// client-supplied, so an escape sequence or a right-to-left override in
/// it must not reach the message the person and the model read.
fn file_label(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    base.chars()
        .filter(|c| {
            !matches!(c, '[' | ']')
                && !c.is_control()
                && !matches!(
                    c,
                    '\u{00ad}' | '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{2069}' | '\u{feff}'
                )
        })
        .take(120)
        .collect::<String>()
        .trim()
        .to_string()
}

/// Whether an attachment claims to be an image the model path would inline:
/// a supported image media type, or a name whose extension is one. Legacy
/// names for the same formats (`.dib`, `image/x-ms-bmp`, `image/x-png`,
/// `image/pjpeg`) claim too, so an empty or pointer file under one reaches
/// validation instead of being stored unclassified. SVG is deliberately
/// absent: it is not an attachment type clients send to models, and it keeps
/// travelling as a file the agent can read.
pub(crate) fn claims_image(name: &str, media_type: &str) -> bool {
    let base = media_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    if matches!(
        base.as_str(),
        "image/png"
            | "image/x-png"
            | "image/apng"
            | "image/jpeg"
            | "image/jpg"
            | "image/pjpeg"
            | "image/gif"
            | "image/webp"
            | "image/avif"
            | "image/avif-sequence"
            | "image/heic"
            | "image/heif"
            | "image/heic-sequence"
            | "image/heif-sequence"
            | "image/bmp"
            | "image/x-ms-bmp"
            | "image/tiff"
    ) {
        return true;
    }
    let extension = std::path::Path::new(name).extension().and_then(|ext| ext.to_str()).unwrap_or("").to_ascii_lowercase();
    matches!(
        extension.as_str(),
        "png"
            | "apng"
            | "jpg"
            | "jpeg"
            | "jpe"
            | "jfif"
            | "gif"
            | "webp"
            | "avif"
            | "avifs"
            | "heic"
            | "heics"
            | "heif"
            | "heifs"
            | "hif"
            | "bmp"
            | "dib"
            | "tif"
            | "tiff"
    )
}

/// The real media type of `bytes` once they are known to decode, or why
/// they cannot be sent. BMP and TIFF report their real type here; the send
/// path converts those to PNG, as uploads already do.
pub(crate) fn validate(bytes: &[u8]) -> Result<&'static str, ImageProblem> {
    // A text stub can carry a byte-order mark from the editor or checkout
    // that last touched it. It changes nothing about the stub, so classify
    // blank and pointer files past it. The format checks below still run
    // on the exact bytes that would be sent.
    let stub = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    if stub.iter().all(u8::is_ascii_whitespace) {
        return Err(ImageProblem::Empty);
    }
    if is_pointer(stub) {
        return Err(ImageProblem::Pointer);
    }
    if let Some(mime) = iso_bmff_image(bytes) {
        return validate_iso_bmff(bytes).map(|()| mime);
    }
    let format = image::guess_format(bytes).map_err(|_| ImageProblem::NotImage)?;
    let mime = match format {
        ImageFormat::Png => "image/png",
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::Gif => "image/gif",
        ImageFormat::WebP => "image/webp",
        ImageFormat::Bmp => "image/bmp",
        ImageFormat::Tiff => "image/tiff",
        // A format the tree can decode but attachments do not send to
        // models (ICO, PNM, …) is not a supported image here.
        _ => return Err(ImageProblem::NotImage),
    };
    decode_fully(bytes, format)?;
    Ok(mime)
}

/// A large-file-storage pointer file: a small text stub whose first line
/// names the pointer format, left where the real file belongs until the
/// checkout fetches it.
fn is_pointer(bytes: &[u8]) -> bool {
    // The pointer format is a first line of its own, so the version line
    // must end the file or end at a line break. Text that merely starts
    // with those words is not a pointer and keeps the generic error.
    let Some(rest) = bytes.strip_prefix(b"version https://git-lfs.github.com/spec/v1") else {
        return false;
    };
    matches!(rest.first(), None | Some(b'\n' | b'\r'))
}

/// Decode the exact bytes, every frame of an animated image included, so
/// corrupt pixel data behind a valid header is rejected here.
fn decode_fully(bytes: &[u8], format: ImageFormat) -> Result<(), ImageProblem> {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(MAX_DECODE_BYTES);
    match format {
        ImageFormat::Png => {
            // The still decode reads the default image only. An animated
            // PNG keeps its later frames in `fdAT` chunks that decode never
            // touches, so a corrupt later frame would reach the model
            // unchecked, unlike GIF and WebP below. Decode every frame too.
            // Sixteen-bit animation is the exception: the frame decoder
            // cannot composite it, and a valid file must not be refused
            // for a decoder limit, so those keep the still decode only.
            let decoder = PngDecoder::with_limits(Cursor::new(bytes), limits.clone()).map_err(|error| match error {
                image::ImageError::Limits(_) => ImageProblem::TooLarge,
                _ => ImageProblem::Corrupt,
            })?;
            let (width, height) = decoder.dimensions();
            if width == 0 || height == 0 {
                return Err(ImageProblem::Corrupt);
            }
            if decoder.total_bytes() > MAX_DECODE_BYTES {
                return Err(ImageProblem::TooLarge);
            }
            let animated = decoder.is_apng().unwrap_or(false);
            let deep = matches!(decoder.color_type(), ColorType::L16 | ColorType::La16 | ColorType::Rgb16 | ColorType::Rgba16);
            DynamicImage::from_decoder(decoder).map_err(|error| match error {
                image::ImageError::Limits(_) => ImageProblem::TooLarge,
                _ => ImageProblem::Corrupt,
            })?;
            if animated && !deep {
                let decoder = PngDecoder::with_limits(Cursor::new(bytes), limits).map_err(|_| ImageProblem::Corrupt)?;
                let frames = decoder.apng().map_err(|_| ImageProblem::Corrupt)?.into_frames();
                decode_frames(frames)?;
            }
            Ok(())
        }
        ImageFormat::Gif => {
            let mut decoder = GifDecoder::new(Cursor::new(bytes)).map_err(|_| ImageProblem::Corrupt)?;
            decoder.set_limits(limits).map_err(|_| ImageProblem::TooLarge)?;
            decode_frames(decoder.into_frames())
        }
        ImageFormat::WebP => {
            let mut decoder = WebPDecoder::new(Cursor::new(bytes)).map_err(|_| ImageProblem::Corrupt)?;
            decoder.set_limits(limits).map_err(|_| ImageProblem::TooLarge)?;
            if decoder.has_animation() {
                decode_frames(decoder.into_frames())
            } else {
                // A still WebP has no frame stream; decode the image itself.
                let (width, height) = decoder.dimensions();
                if width == 0 || height == 0 {
                    return Err(ImageProblem::Corrupt);
                }
                if decoder.total_bytes() > MAX_DECODE_BYTES {
                    return Err(ImageProblem::TooLarge);
                }
                DynamicImage::from_decoder(decoder).map_err(|error| match error {
                    image::ImageError::Limits(_) => ImageProblem::TooLarge,
                    _ => ImageProblem::Corrupt,
                })?;
                Ok(())
            }
        }
        _ => {
            let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format().map_err(|_| ImageProblem::NotImage)?;
            reader.limits(limits);
            // The limits ride into decoder creation, so an image past the
            // dimension or decode budget fails here, not only while its
            // pixels decode. That is too large, not corrupt, the same
            // naming the GIF and WebP paths above already give it.
            let decoder = reader.into_decoder().map_err(|error| match error {
                image::ImageError::Limits(_) => ImageProblem::TooLarge,
                _ => ImageProblem::Corrupt,
            })?;
            let (width, height) = decoder.dimensions();
            if width == 0 || height == 0 {
                return Err(ImageProblem::Corrupt);
            }
            if decoder.total_bytes() > MAX_DECODE_BYTES {
                return Err(ImageProblem::TooLarge);
            }
            DynamicImage::from_decoder(decoder).map_err(|error| match error {
                image::ImageError::Limits(_) => ImageProblem::TooLarge,
                _ => ImageProblem::Corrupt,
            })?;
            Ok(())
        }
    }
}

fn decode_frames(frames: image::Frames<'_>) -> Result<(), ImageProblem> {
    let mut decoded: u64 = 0;
    let mut count = 0usize;
    for frame in frames {
        let frame = frame.map_err(|error| match error {
            image::ImageError::Limits(_) => ImageProblem::TooLarge,
            _ => ImageProblem::Corrupt,
        })?;
        count += 1;
        decoded += u64::from(frame.buffer().width()) * u64::from(frame.buffer().height()) * 4;
        if count > MAX_FRAMES || decoded > MAX_DECODE_BYTES {
            return Err(ImageProblem::TooLarge);
        }
    }
    if count == 0 {
        return Err(ImageProblem::Corrupt);
    }
    Ok(())
}

/// The media type an ISO-BMFF image brand claims, if the bytes start with
/// an `ftyp` box naming one. A specific major brand decides. A generic
/// major brand (`mif1`, `miaf`, and kin) names only the container family,
/// so the compatible brands in the same box decide instead: an AVIF file
/// from an encoder that leads with `mif1` is AVIF, not the HEIC the
/// generic brand alone would report, and the real format wins (#535).
fn iso_bmff_image(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() < 16 || &bytes[4..8] != b"ftyp" {
        return None;
    }
    match &bytes[8..12] {
        b"avif" | b"avis" | b"avio" => return Some("image/avif"),
        b"heic" | b"heix" | b"hevc" | b"hevx" | b"heim" | b"heis" | b"hevm" | b"hevs" => return Some("image/heic"),
        _ => {}
    }
    // Compatible brands follow the major brand and minor version, inside
    // the `ftyp` box only. A declared size of 0 runs to the end of the
    // file and the container walk rejects that shape; the large-size
    // form (1) puts no brands where this scan reads.
    let declared = u32::from_be_bytes(bytes.get(..4)?.try_into().ok()?) as usize;
    let end = match declared {
        0 => bytes.len(),
        1 => 16,
        size => size.min(bytes.len()),
    };
    for brand in bytes.get(16..end).unwrap_or(&[]).as_chunks::<4>().0 {
        match brand {
            b"avif" | b"avis" | b"avio" => return Some("image/avif"),
            b"heic" | b"heix" | b"hevc" | b"hevx" | b"heim" | b"heis" | b"hevm" | b"hevs" => return Some("image/heic"),
            _ => {}
        }
    }
    // A generic major brand with no specific one beside it keeps the HEIC
    // reading it has today. A major brand naming no image family at all
    // is not an image here, however the later boxes look.
    matches!(&bytes[8..12], b"heim" | b"heis" | b"hevm" | b"hevs" | b"mif1" | b"mif2" | b"msf1").then_some("image/heic")
}

/// Walk the top-level boxes of an AVIF/HEIC file: they must tile the file
/// exactly, the image data (`mdat`) must be present and non-empty, and the
/// description (`meta`) must declare a real image size. A header-only or
/// truncated file fails here even though no pixel decoder for these formats
/// is in the tree.
fn validate_iso_bmff(bytes: &[u8]) -> Result<(), ImageProblem> {
    let mut offset = 0usize;
    let (mut meta, mut mdat) = (None, false);
    while offset < bytes.len() {
        let (kind, payload, end) = read_box(bytes, offset, bytes.len())?;
        match kind {
            b"meta" => meta = Some(payload),
            b"mdat" => mdat = !payload.is_empty(),
            _ => {}
        }
        offset = end;
    }
    let meta = meta.filter(|_| mdat).ok_or(ImageProblem::Corrupt)?;
    // `meta` is a full box: four bytes of version and flags, then children.
    if meta.len() < 4 {
        return Err(ImageProblem::Corrupt);
    }
    let children = meta.start + 4..meta.end;
    let (width, height) = declared_size(bytes, children, 0)?.ok_or(ImageProblem::Corrupt)?;
    if width == 0 || height == 0 {
        return Err(ImageProblem::Corrupt);
    }
    if width > MAX_DIMENSION || height > MAX_DIMENSION || u64::from(width) * u64::from(height) * 4 > MAX_DECODE_BYTES {
        return Err(ImageProblem::TooLarge);
    }
    Ok(())
}

/// One ISO-BMFF box starting at `offset` inside a parent ending at
/// `parent_end`: its kind, its payload range, and where it ends. The box
/// must fit inside its parent.
fn read_box(bytes: &[u8], offset: usize, parent_end: usize) -> Result<(&[u8], std::ops::Range<usize>, usize), ImageProblem> {
    let header = bytes.get(offset..offset + 8).filter(|_| offset + 8 <= parent_end).ok_or(ImageProblem::Corrupt)?;
    let size = u32::from_be_bytes(header[..4].try_into().map_err(|_| ImageProblem::Corrupt)?) as u64;
    let (box_len, payload_at) = match size {
        1 => {
            let large = bytes.get(offset + 8..offset + 16).filter(|_| offset + 16 <= parent_end).ok_or(ImageProblem::Corrupt)?;
            (u64::from_be_bytes(large.try_into().map_err(|_| ImageProblem::Corrupt)?), offset + 16)
        }
        0 => ((parent_end - offset) as u64, offset + 8),
        size => (size, offset + 8),
    };
    let end = offset.checked_add(usize::try_from(box_len).map_err(|_| ImageProblem::Corrupt)?).ok_or(ImageProblem::Corrupt)?;
    if end > parent_end || (end <= payload_at && &header[4..8] != b"free") {
        return Err(ImageProblem::Corrupt);
    }
    Ok((&header[4..8], payload_at..end, end))
}

/// How deep the `meta` walk may nest. Real files declare their size two
/// containers down (`iprp` holding `ipco`); a crafted file can nest those
/// boxes millions deep inside the upload cap, and validation must refuse
/// it in words instead of overflowing the stack.
const MAX_BOX_DEPTH: usize = 8;

/// The largest image size (`ispe`) declared under a `meta` box, walking the
/// `iprp` and `ipco` containers that hold it. Every box level walked must
/// tile its parent exactly, so a description that runs past its container
/// or leaves a torn remainder is corrupt, not merely unusual. Thumbnails
/// and grid tiles declare their own sizes; the largest is the one the
/// decode budget has to cover.
fn declared_size(bytes: &[u8], range: std::ops::Range<usize>, depth: usize) -> Result<Option<(u32, u32)>, ImageProblem> {
    if depth > MAX_BOX_DEPTH {
        return Err(ImageProblem::Corrupt);
    }
    let mut largest: Option<(u32, u32)> = None;
    let mut offset = range.start;
    while offset < range.end {
        let (kind, payload, end) = read_box(bytes, offset, range.end)?;
        match kind {
            b"ispe" => {
                let body = bytes.get(payload).ok_or(ImageProblem::Corrupt)?;
                // Full box header, then width and height.
                if body.len() < 12 {
                    return Err(ImageProblem::Corrupt);
                }
                let width = u32::from_be_bytes(body[4..8].try_into().map_err(|_| ImageProblem::Corrupt)?);
                let height = u32::from_be_bytes(body[8..12].try_into().map_err(|_| ImageProblem::Corrupt)?);
                if largest.is_none_or(|(w, h)| u64::from(width) * u64::from(height) > u64::from(w) * u64::from(h)) {
                    largest = Some((width, height));
                }
            }
            b"iprp" | b"ipco" => {
                if let Some(size) = declared_size(bytes, payload, depth + 1)?
                    && largest.is_none_or(|(w, h)| u64::from(size.0) * u64::from(size.1) > u64::from(w) * u64::from(h))
                {
                    largest = Some(size);
                }
            }
            _ => {}
        }
        offset = end;
    }
    if offset != range.end {
        return Err(ImageProblem::Corrupt);
    }
    Ok(largest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, ImageFormat, Rgba, RgbaImage};
    use std::io::Cursor;

    fn encoded(format: ImageFormat) -> Vec<u8> {
        let source = DynamicImage::ImageRgba8(RgbaImage::from_pixel(24, 16, Rgba([200, 40, 90, 255])));
        let mut bytes = Cursor::new(Vec::new());
        source.write_to(&mut bytes, format).unwrap();
        bytes.into_inner()
    }

    #[test]
    fn valid_images_report_their_real_format() {
        for (format, mime) in [
            (ImageFormat::Png, "image/png"),
            (ImageFormat::Jpeg, "image/jpeg"),
            (ImageFormat::Gif, "image/gif"),
            (ImageFormat::WebP, "image/webp"),
            (ImageFormat::Bmp, "image/bmp"),
            (ImageFormat::Tiff, "image/tiff"),
        ] {
            assert_eq!(validate(&encoded(format)), Ok(mime), "{format:?}");
        }
        // The real format wins over the name it arrived with.
        assert!(claims_image("photo.png", "image/png"));
        assert_eq!(validate(&encoded(ImageFormat::Jpeg)), Ok("image/jpeg"));
    }

    #[test]
    fn empty_text_and_pointer_files_are_named_for_what_they_are() {
        assert_eq!(validate(b""), Err(ImageProblem::Empty));
        assert_eq!(validate(b"just some notes, renamed\n"), Err(ImageProblem::NotImage));
        let pointer = b"version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 1234\n";
        assert_eq!(validate(pointer), Err(ImageProblem::Pointer));
        // Blank files and stubs touched by an editor or a Windows checkout
        // keep their specific errors: whitespace only, a byte-order mark,
        // and CRLF line endings change nothing about what the file is.
        assert_eq!(validate(b"  \n\t\r\n"), Err(ImageProblem::Empty));
        assert_eq!(validate(b"\xef\xbb\xbf"), Err(ImageProblem::Empty));
        assert_eq!(validate(b"\xef\xbb\xbfversion https://git-lfs.github.com/spec/v1\noid sha256:abc\n"), Err(ImageProblem::Pointer));
        assert_eq!(validate(b"version https://git-lfs.github.com/spec/v1\r\noid sha256:abc\r\n"), Err(ImageProblem::Pointer));
        // Words after the version on its line mean plain text, not a pointer.
        assert_eq!(validate(b"version https://git-lfs.github.com/spec/v1 notes\n"), Err(ImageProblem::NotImage));
        assert!(error_text(Some("empty.png"), ImageProblem::Empty).contains("empty.png"));
        assert!(error_text(Some("shot.png"), ImageProblem::Pointer).contains("fetch the real file first"));
        // The not-an-image error names every supported format, BMP and TIFF
        // included, so a rejected bitmap does not read as unsupported.
        let text = error_text(Some("drawing.bmp"), ImageProblem::NotImage);
        assert!(text.contains("BMP") && text.contains("TIFF"), "{text}");
        // Filename only, never a path.
        let text = error_text(Some("/home/me/private/shot.png"), ImageProblem::Corrupt);
        assert!(text.contains("shot.png") && !text.contains("/home/me"), "{text}");
    }

    #[test]
    fn a_valid_header_with_corrupt_pixels_is_rejected() {
        // Header only: signature and IHDR, nothing after.
        assert_eq!(validate(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR"), Err(ImageProblem::Corrupt));
        // A whole PNG with its pixel data scrambled.
        let mut png = encoded(ImageFormat::Png);
        let mid = png.len() / 2;
        for byte in &mut png[mid..mid + 8] {
            *byte ^= 0xff;
        }
        assert_eq!(validate(&png), Err(ImageProblem::Corrupt));
        // Truncated JPEG and GIF.
        let jpeg = encoded(ImageFormat::Jpeg);
        assert_eq!(validate(&jpeg[..jpeg.len() / 3]), Err(ImageProblem::Corrupt));
        let gif = encoded(ImageFormat::Gif);
        assert_eq!(validate(&gif[..gif.len() - 4]), Err(ImageProblem::Corrupt));
    }

    fn chunk(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut out = (payload.len() as u32).to_be_bytes().to_vec();
        out.extend_from_slice(kind);
        out.extend_from_slice(payload);
        let mut crc = 0xffff_ffffu32;
        for byte in kind.iter().chain(payload) {
            crc ^= u32::from(*byte);
            for _ in 0..8 {
                crc = if crc & 1 == 1 { (crc >> 1) ^ 0xedb8_8320 } else { crc >> 1 };
            }
        }
        out.extend_from_slice(&(!crc).to_be_bytes());
        out
    }

    fn stored_zlib(raw: &[u8]) -> Vec<u8> {
        let mut out = vec![0x78, 0x01, 0x01];
        out.extend_from_slice(&(raw.len() as u16).to_le_bytes());
        out.extend_from_slice(&(!(raw.len() as u16)).to_le_bytes());
        out.extend_from_slice(raw);
        let (mut a, mut b) = (1u32, 0u32);
        for byte in raw {
            a = (a + u32::from(*byte)) % 65_521;
            b = (b + a) % 65_521;
        }
        out.extend_from_slice(&((b << 16) | a).to_be_bytes());
        out
    }

    fn frame_control(sequence: u32) -> Vec<u8> {
        let mut payload = sequence.to_be_bytes().to_vec();
        for value in [2u32, 2, 0, 0] {
            payload.extend_from_slice(&value.to_be_bytes());
        }
        payload.extend_from_slice(&[0, 1, 0, 10, 0, 0]);
        payload
    }

    /// A two-frame animated PNG whose second frame carries `second` as its
    /// zlib stream, so a test can corrupt that frame alone.
    fn apng(second: &[u8]) -> Vec<u8> {
        let row = [0u8, 200, 40, 90, 255, 200, 40, 90, 255];
        let raw: Vec<u8> = row.iter().chain(&row).copied().collect();
        let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
        bytes.extend(chunk(b"IHDR", &[0, 0, 0, 2, 0, 0, 0, 2, 8, 6, 0, 0, 0]));
        bytes.extend(chunk(b"acTL", &[0, 0, 0, 2, 0, 0, 0, 0]));
        bytes.extend(chunk(b"fcTL", &frame_control(0)));
        bytes.extend(chunk(b"IDAT", &stored_zlib(&raw)));
        bytes.extend(chunk(b"fcTL", &frame_control(1)));
        let mut fdat = 2u32.to_be_bytes().to_vec();
        fdat.extend_from_slice(second);
        bytes.extend(chunk(b"fdAT", &fdat));
        bytes.extend(chunk(b"IEND", &[]));
        bytes
    }

    #[test]
    fn a_corrupt_later_apng_frame_is_rejected() {
        let row = [0u8, 40, 90, 200, 255, 40, 90, 200, 255];
        let raw: Vec<u8> = row.iter().chain(&row).copied().collect();
        assert_eq!(validate(&apng(&stored_zlib(&raw))), Ok("image/png"));
        // The default image still decodes; only the second frame is broken.
        let mut broken = stored_zlib(&raw);
        broken.truncate(broken.len() / 2);
        assert_eq!(validate(&apng(&broken)), Err(ImageProblem::Corrupt));
    }

    fn bmff(brand: &[u8; 4], boxes: &[(&[u8; 4], &[u8])]) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut push = |kind: &[u8; 4], payload: &[u8]| {
            bytes.extend_from_slice(&((payload.len() + 8) as u32).to_be_bytes());
            bytes.extend_from_slice(kind);
            bytes.extend_from_slice(payload);
        };
        let mut ftyp = brand.to_vec();
        ftyp.extend_from_slice(&[0, 0, 0, 0]);
        push(b"ftyp", &ftyp);
        for (kind, payload) in boxes {
            push(kind, payload);
        }
        bytes
    }

    /// A `meta` payload declaring one image of the given size, shaped the
    /// way encoders write it: full box header, then `iprp` holding `ipco`
    /// holding `ispe`.
    fn meta_declaring(width: u32, height: u32) -> Vec<u8> {
        fn boxed(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
            let mut bytes = ((payload.len() + 8) as u32).to_be_bytes().to_vec();
            bytes.extend_from_slice(kind);
            bytes.extend_from_slice(payload);
            bytes
        }
        let mut ispe = vec![0; 4];
        ispe.extend_from_slice(&width.to_be_bytes());
        ispe.extend_from_slice(&height.to_be_bytes());
        let mut meta = vec![0; 4];
        meta.extend_from_slice(&boxed(b"iprp", &boxed(b"ipco", &boxed(b"ispe", &ispe))));
        meta
    }

    #[test]
    fn avif_and_heic_containers_must_be_whole() {
        let meta = meta_declaring(640, 480);
        let avif = bmff(b"avif", &[(b"meta", &meta), (b"mdat", &[1; 32])]);
        assert_eq!(validate(&avif), Ok("image/avif"));
        let heic = bmff(b"heic", &[(b"meta", &meta), (b"mdat", &[1; 32])]);
        assert_eq!(validate(&heic), Ok("image/heic"));
        // The HEVC sequence brand is a HEIC image too, not a video.
        let sequence = bmff(b"hevx", &[(b"meta", &meta), (b"mdat", &[1; 32])]);
        assert_eq!(validate(&sequence), Ok("image/heic"));
        // Header only, missing image data, and a box running past the end.
        assert_eq!(validate(&bmff(b"avif", &[])), Err(ImageProblem::Corrupt));
        assert_eq!(validate(&bmff(b"avif", &[(b"meta", &meta)])), Err(ImageProblem::Corrupt));
        let mut truncated = avif.clone();
        truncated.truncate(truncated.len() - 8);
        assert_eq!(validate(&truncated), Err(ImageProblem::Corrupt));
        // Image data with no declared size, a zero size, and a size past
        // the decode budget are each named for what they are.
        assert_eq!(validate(&bmff(b"avif", &[(b"meta", &[0; 16]), (b"mdat", &[1; 32])])), Err(ImageProblem::Corrupt));
        assert_eq!(validate(&bmff(b"heic", &[(b"meta", &meta_declaring(0, 480)), (b"mdat", &[1; 32])])), Err(ImageProblem::Corrupt));
        assert_eq!(validate(&bmff(b"heic", &[(b"meta", &meta_declaring(40_000, 480)), (b"mdat", &[1; 32])])), Err(ImageProblem::TooLarge));
        // A description box torn inside `meta` does not tile its parent.
        let mut torn = meta.clone();
        torn.truncate(torn.len() - 4);
        assert_eq!(validate(&bmff(b"avif", &[(b"meta", &torn), (b"mdat", &[1; 32])])), Err(ImageProblem::Corrupt));
    }

    #[test]
    fn deeply_nested_description_boxes_are_refused_not_followed() {
        // A crafted file can nest `iprp` boxes far past any real encoder
        // inside the upload cap. The walk must refuse it as corrupt
        // instead of recursing until the stack gives out.
        fn boxed(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
            let mut bytes = ((payload.len() + 8) as u32).to_be_bytes().to_vec();
            bytes.extend_from_slice(kind);
            bytes.extend_from_slice(payload);
            bytes
        }
        let mut inner = vec![0; 4];
        inner.extend_from_slice(&640u32.to_be_bytes());
        inner.extend_from_slice(&480u32.to_be_bytes());
        let mut nested = boxed(b"ispe", &inner);
        for _ in 0..64 {
            nested = boxed(b"iprp", &nested);
        }
        let mut meta = vec![0; 4];
        meta.extend_from_slice(&nested);
        assert_eq!(validate(&bmff(b"avif", &[(b"meta", &meta), (b"mdat", &[1; 32])])), Err(ImageProblem::Corrupt));
        // The nesting a real encoder writes still validates.
        let meta = meta_declaring(640, 480);
        assert_eq!(validate(&bmff(b"avif", &[(b"meta", &meta), (b"mdat", &[1; 32])])), Ok("image/avif"));
    }

    #[test]
    fn an_image_past_the_dimension_budget_is_too_large_not_corrupt() {
        // One pixel past the dimension budget, in formats that decode
        // through the shared path. The limit fires while the decoder is
        // created, and the error must name the size, not corruption, so
        // the person is not told to re-attach the same file.
        for format in [ImageFormat::Jpeg, ImageFormat::Bmp] {
            let source = DynamicImage::ImageRgba8(RgbaImage::from_pixel(MAX_DIMENSION + 1, 2, Rgba([200, 40, 90, 255])));
            let mut bytes = Cursor::new(Vec::new());
            source.write_to(&mut bytes, format).unwrap();
            assert_eq!(validate(&bytes.into_inner()), Err(ImageProblem::TooLarge), "{format:?}");
        }
    }

    #[test]
    fn claims_follow_the_name_or_the_reported_type_but_never_svg() {
        assert!(claims_image("photo.png", "application/octet-stream"));
        assert!(claims_image("photo", "image/jpeg"));
        assert!(claims_image("scan.jfif", "application/octet-stream"));
        // Sequence names and the .hif name claim the same byte check, so an
        // empty or pointer sequence file cannot slip in unclassified.
        assert!(claims_image("burst.avifs", "application/octet-stream"));
        assert!(claims_image("burst.heics", "application/octet-stream"));
        assert!(claims_image("live.heifs", "application/octet-stream"));
        assert!(claims_image("shot.hif", "application/octet-stream"));
        assert!(claims_image("burst", "image/avif-sequence"));
        assert!(claims_image("burst", "image/heic-sequence"));
        assert!(claims_image("live", "image/heif-sequence"));
        // Legacy names for supported formats claim the same byte check.
        assert!(claims_image("drawing.dib", "application/octet-stream"));
        assert!(claims_image("drawing", "image/x-ms-bmp"));
        assert!(claims_image("photo", "image/x-png"));
        assert!(claims_image("photo", "image/pjpeg"));
        // Animated PNG and the short JPEG name claim their real formats too,
        // so their bytes are checked like any other image (#535).
        assert!(claims_image("sticker.apng", "application/octet-stream"));
        assert!(claims_image("photo", "image/apng"));
        assert!(claims_image("photo.jpe", "application/octet-stream"));
        assert!(!claims_image("diagram.svg", "image/svg+xml"));
        assert!(!claims_image("notes.md", "text/markdown"));
        assert!(!claims_image("clip.mp4", "video/mp4"));
    }

    fn bmff_compat(major: &[u8; 4], compatible: &[&[u8; 4]], meta_payload: &[u8]) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut push = |kind: &[u8; 4], payload: &[u8]| {
            bytes.extend_from_slice(&((payload.len() + 8) as u32).to_be_bytes());
            bytes.extend_from_slice(kind);
            bytes.extend_from_slice(payload);
        };
        let mut ftyp = major.to_vec();
        ftyp.extend_from_slice(&[0, 0, 0, 0]);
        for brand in compatible {
            ftyp.extend_from_slice(*brand);
        }
        push(b"ftyp", &ftyp);
        push(b"meta", meta_payload);
        push(b"mdat", &[1; 32]);
        bytes
    }

    #[test]
    fn a_generic_major_brand_lets_the_compatible_brands_name_the_format() {
        // An AVIF encoder leading with the generic HEIF brand: the file is
        // AVIF, not the HEIC the major brand alone reports.
        let meta = meta_declaring(640, 480);
        let avif = bmff_compat(b"mif1", &[b"avif", b"mif1", b"miaf"], &meta);
        assert_eq!(validate(&avif), Ok("image/avif"));
        // A generic MIAF lead with a HEIC compatible brand is a HEIC image.
        let heic = bmff_compat(b"miaf", &[b"mif1", b"heic"], &meta);
        assert_eq!(validate(&heic), Ok("image/heic"));
        // Generic brands alone name no codec, so nothing is claimed.
        let generic = bmff_compat(b"miaf", &[b"mif1", b"miaf"], &[0; 16]);
        assert_eq!(validate(&generic), Err(ImageProblem::NotImage));
        // A sequence brand beside a generic major brand names the format
        // too, the same as when it leads the file.
        let sequence = bmff_compat(b"miaf", &[b"mif1", b"hevx"], &meta);
        assert_eq!(validate(&sequence), Ok("image/heic"));
        // A specific major brand decides over the compatible list.
        let specific = bmff_compat(b"avif", &[b"heic"], &meta);
        assert_eq!(validate(&specific), Ok("image/avif"));
        // Brands are read inside the ftyp box only: the same four bytes in
        // the next box are payload, not a claim.
        let mut meta = b"avif".to_vec();
        meta.extend_from_slice(&[0; 12]);
        let payload = bmff_compat(b"miaf", &[b"mif1"], &meta);
        assert_eq!(validate(&payload), Err(ImageProblem::NotImage));
    }

    #[test]
    fn the_error_label_strips_control_and_direction_marks_from_the_name() {
        // Escape sequences, line breaks and invisible marks in a client
        // supplied name never reach the message; the readable name does.
        let text = error_text(Some("shot\u{1b}[31m\n\u{202e}gnp\u{2066}.png\u{200b}\u{061c}\u{2069}"), ImageProblem::Corrupt);
        assert!(text.contains("shot31mgnp.png"), "{text}");
        assert!(!text.chars().any(|c| c.is_control()), "{text:?}");
        assert!(!text.contains('\u{202e}') && !text.contains('\u{200b}'), "{text:?}");
        assert!(!text.contains('\u{2066}') && !text.contains('\u{2069}') && !text.contains('\u{061c}'), "{text:?}");
        // A name that is only marks leaves no label at all.
        assert_eq!(
            error_text(Some("\u{202e}\u{200b}\u{2066}\u{061c}"), ImageProblem::Empty),
            "[attached image could not be sent: the file is empty.]"
        );
    }
}
